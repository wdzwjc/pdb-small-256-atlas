(() => {
  "use strict";

  const PDB_CP_ATLAS_URL = "https://wdzwjc.github.io/pdb-cyclic-peptides/";
  const HA_LIMIT = 256;
  const CAT_NAMES = [
    "small_molecule",
    "linear_peptide",
    "cyclic_peptide",
    "glycan",
    "nucleic_oligo",
    "buffer_ion",
  ];
  const ORGANIC_CATS = ["small_molecule", "linear_peptide", "cyclic_peptide", "glycan", "nucleic_oligo"];

  const CAT_META = {
    small_molecule: { label: "Ligand", cls: "badge-sm" },
    linear_peptide: { label: "Linear Pep", cls: "badge-lp" },
    cyclic_peptide: { label: "Cyclic Pep", cls: "badge-cp" },
    glycan: { label: "Glycan", cls: "badge-gly" },
    nucleic_oligo: { label: "Nucleic", cls: "badge-nuc" },
    buffer_ion: { label: "Buf/Ion", cls: "badge-buf" },
  };

  const METH_LABEL = { X: "X-RAY", E: "CRYO-EM", N: "NMR", O: "OTHER" };
  const $ = (id) => document.getElementById(id);

  // Loaded category data cache: cat -> array of compact item objects
  const catCache = new Map();
  const svgCache = new Map();
  let RDKit = null;
  let rdkitReadyPromise = null;

  const state = {
    summary: null,
    cat: "organic_all",
    q: "",
    haMin: 1,
    haMax: HA_LIMIT,
    ringMin: null,
    ringMax: null,
    receptor: "all",
    method: "all",
    maxRes: null,
    cpOnly: false,
    sort: "ha_asc",
    page: 1,
    pageSize: 48,
    boldRing: false,
    show2dH: false, // false = standard skeletal (heteroatom H only); true = explicit all-atom H
    filtered: [],
    // Modal / 3D state
    activeItem: null,
    activeInst: null,
    viewer3d: null,
    style3d: "stick",
    showPocket: false,
    show3dH: false,
    showAllAltlocs: false,
    selectedModel: null,
    availableModels: [],
    spin3d: false,
    lastCifData: null,
  };

  function escHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtNum(n) {
    if (n === null || n === undefined || n === "") return "—";
    return Number(n).toLocaleString();
  }

  function initRDKitEngine() {
    if (rdkitReadyPromise) return rdkitReadyPromise;
    rdkitReadyPromise = (async () => {
      if (typeof window.initRDKitModule !== "function") return null;
      try {
        RDKit = await window.initRDKitModule({
          locateFile: (file) => `vendor/${file}`,
        });
        return RDKit;
      } catch (err) {
        console.warn("RDKit WASM init warning:", err);
        return null;
      }
    })();
    return rdkitReadyPromise;
  }

  function decodeRow(r) {
    // 0:id, 1:cat_idx, 2:ha, 3:mw, 4:mr, 5:nr, 6:na, 7:cov, 8:bnd, 9:ccd, 10:n_res,
    // 11:name, 12:smi, 13:ik14, 14:cp_id, 15:np, 16:res, 17:meth, 18:date, 19:pdbs
    const cat = CAT_NAMES[r[1]] || "small_molecule";
    const pdbs = r[19] || [];
    const pdbStr = pdbs.map((x) => x[0]).join(" ");
    return {
      id: r[0],
      cat,
      ha: r[2],
      mw: r[3],
      mr: r[4],
      nr: r[5],
      na: r[6],
      cov: r[7],
      bnd: r[8] || "",
      ccd: r[9] || "",
      n_res: r[10] || 1,
      name: r[11] || r[9] || r[0],
      smi: r[12] || "",
      ik14: r[13] || "",
      cp_id: r[14] || "",
      np: r[15] || 1,
      res: r[16],
      meth: r[17] || "",
      date: r[18] || "",
      pdbs,
      _search: `${r[0]} ${r[9]} ${r[11]} ${r[13]} ${r[14]} ${pdbStr} ${r[12]}`.toLowerCase(),
    };
  }

  async function fetchJsonWithRetry(url, retries = 3) {
    let lastErr = null;
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } catch (err) {
        lastErr = err;
        if (attempt < retries - 1) {
          await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
        }
      }
    }
    throw lastErr || new Error(`Failed loading ${url}`);
  }

  async function ensureCategoryLoaded(cat) {
    if (catCache.has(cat)) return catCache.get(cat);
    const raw = await fetchJsonWithRetry(`data/cat_${cat}.json`, 3);
    const decoded = raw.map(decodeRow);
    catCache.set(cat, decoded);
    return decoded;
  }

  async function getActivePool() {
    let needed = [];
    if (state.cat === "organic_all") needed = ORGANIC_CATS;
    else if (state.cat === "all") needed = CAT_NAMES;
    else needed = [state.cat];

    const missing = needed.filter((c) => !catCache.has(c));
    if (missing.length) {
      $("loading-banner").textContent = `Loading ${missing.map((c) => c.replace(/_/g, " ")).join(", ")} index...`;
      $("loading-banner").classList.remove("hidden");
      // Fetch politely (2 concurrent) to avoid GitHub Pages HTTP/2 stream saturation on cold loads
      for (let i = 0; i < missing.length; i += 2) {
        await Promise.all(missing.slice(i, i + 2).map(ensureCategoryLoaded));
      }
      $("loading-banner").classList.add("hidden");
    }

    if (needed.length === 1) return catCache.get(needed[0]) || [];
    const out = [];
    for (const c of needed) {
      const arr = catCache.get(c);
      if (arr) {
        for (let i = 0; i < arr.length; i++) out.push(arr[i]);
      }
    }
    return out;
  }

  function renderIonSvg(item) {
    const label = item.ccd || item.smi.replace(/[\[\]]/g, "") || item.name.slice(0, 6);
    const sub = item.smi || "";
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 260">
      <circle cx="180" cy="122" r="52" fill="#e0f2fe" stroke="#0284c7" stroke-width="3"/>
      <text x="180" y="132" text-anchor="middle" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="30" font-weight="700" fill="#0f172a">${escHtml(label)}</text>
      <text x="180" y="206" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#475569">${escHtml(sub)}</text>
    </svg>`;
  }

  function render2DSvg(item, w = 360, h = 260) {
    const hTag = state.show2dH ? "allH" : "autoH";
    const key = `${item.id}:${w}x${h}:${hTag}`;
    if (svgCache.has(key)) return svgCache.get(key);

    if (item.ha <= 1 || !item.smi) {
      const ionSvg = renderIonSvg(item);
      svgCache.set(key, ionSvg);
      return ionSvg;
    }
    if (!RDKit) return "";

    let mol = null;
    let sanitized = true;
    try {
      mol = RDKit.get_mol(item.smi);
      if (!mol || !mol.is_valid()) {
        if (mol) mol.delete();
        // Fallback for organometallics / unusual valences: parse without strict organic sanitization!
        mol = RDKit.get_mol(item.smi, JSON.stringify({ sanitize: false }));
        sanitized = false;
      }
      if (!mol || !mol.is_valid()) {
        if (mol) mol.delete();
        return "";
      }
      if (state.show2dH && sanitized && typeof mol.add_hs_in_place === "function") {
        try {
          mol.add_hs_in_place();
        } catch {
          // Keep heavy-atom mol if add_hs fails on unusual valence
        }
      }
      const drawOpts = {
        width: w,
        height: h,
        bondLineWidth: 1.6,
        padding: 0.08,
        minFontSize: 9,
        maxFontSize: 14,
        addStereoAnnotation: false,
        clearBackground: false,
        fixedBondLength: 22,
      };

      // Highlight macrocycle ring (>= 9 atoms) in soft translucent blue matching PDB CP Atlas!
      if (item.mr >= 9 && typeof mol.get_substruct_matches === "function") {
        // Use simple RDKit ring highlight via macrocycle SMARTS or ring info if exposed
        // In RDKit MinimalLib, highlightColour applies to any provided atoms/bonds
        // We highlight rings >= 9 via RDKit SMARTS [!r3&!r4&!r5&!r6&!r7&!r8&R] (atoms strictly in rings >= 9)!
        let qmol = null;
        try {
          qmol = RDKit.get_qmol("[R;!r3;!r4;!r5;!r6;!r7;!r8]");
          if (qmol && qmol.is_valid()) {
            const matchesJson = mol.get_substruct_matches(qmol);
            const matches = JSON.parse(matchesJson || "[]");
            if (matches.length >= 9) {
              const aSet = new Set();
              for (const m of matches) {
                for (const a of m.atoms || []) aSet.add(a);
              }
              if (aSet.size >= 9) {
                drawOpts.atoms = [...aSet];
                drawOpts.highlightColour = [0.22, 0.56, 0.96, 0.35];
                // Also infer macrocycle bonds using a bond SMARTS query
                let bq = null;
                try {
                  bq = RDKit.get_qmol("[R;!r3;!r4;!r5;!r6;!r7;!r8]~@[R;!r3;!r4;!r5;!r6;!r7;!r8]");
                  if (bq && bq.is_valid()) {
                    const bm = JSON.parse(mol.get_substruct_matches(bq) || "[]");
                    const bSet = new Set();
                    for (const m of bm) {
                      for (const b of m.bonds || []) bSet.add(b);
                    }
                    if (bSet.size > 0) drawOpts.bonds = [...bSet];
                  }
                } finally {
                  if (bq) bq.delete();
                }
              }
            }
          }
        } catch {
          // Graceful fallback without highlight
        } finally {
          if (qmol) qmol.delete();
        }
      }

      let svg = mol.get_svg_with_highlights(JSON.stringify(drawOpts));
      svg = svg.replace(/<\?xml[^>]*\?>\s*/g, "");
      svg = svg.replace(/<!--[\s\S]*?-->\s*/g, "");
      svg = svg.replace(/width='[^']*'\s*height='[^']*'\s*/, "");
      if (!svg.includes("viewBox")) {
        svg = svg.replace("<svg ", `<svg viewBox='0 0 ${w} ${h}' `);
      }
      // Tag macrocycle highlight paths/ellipses with mr-bond / mr-atom for Bold Ring: ON!
      svg = svg.replace(/<path([^>]*fill:#388EF4[^>]*>)/gi, (m, rest) => {
        if (/class='/.test(rest)) return `<path${rest.replace(/class='([^']*)'/, "class='$1 mr-bond'")}`;
        return `<path class='mr-bond'${rest}`;
      });
      svg = svg.replace(/<ellipse([^>]*fill:#388EF4[^>]*>)/gi, (m, rest) => {
        if (/class='/.test(rest)) return `<ellipse${rest.replace(/class='([^']*)'/, "class='$1 mr-atom'")}`;
        return `<ellipse class='mr-atom'${rest}`;
      });

      svgCache.set(key, svg);
      if (svgCache.size > 1500) {
        svgCache.delete(svgCache.keys().next().value);
      }
      return svg;
    } catch {
      return "";
    } finally {
      if (mol) mol.delete();
    }
  }

  function renderSummaryStats() {
    const s = state.summary;
    if (!s) return;
    const cs = s.cat_stats || {};
    const sm = cs.small_molecule || {};
    const lp = cs.linear_peptide || {};
    const cp = cs.cyclic_peptide || {};
    const gl = cs.glycan || {};
    const nu = cs.nucleic_oligo || {};
    const bu = cs.buffer_ion || {};

    $("stat-total-graphs").textContent = `of ${fmtNum(s.total_graphs)} total PDB graphs`;
    $("stat-sm").textContent = fmtNum(sm.graphs);
    $("stat-sm-sub").textContent = `${fmtNum(sm.ha_le96)} with ≤96 HA · ${fmtNum(sm.macrocycles)} macrocycles`;
    $("stat-pep").textContent = fmtNum((lp.graphs || 0) + (cp.graphs || 0));
    $("stat-pep-sub").textContent = `${fmtNum(lp.graphs)} linear · ${fmtNum(cp.graphs)} cyclic`;
    $("stat-glynuc").textContent = fmtNum((gl.graphs || 0) + (nu.graphs || 0));
    $("stat-glynuc-sub").textContent = `${fmtNum(gl.graphs)} glycans · ${fmtNum(nu.graphs)} oligos`;
    $("stat-le96").textContent = fmtNum(s.ha_le96_non_buffer);
    $("stat-scanned").textContent = `Scanned ${fmtNum(s.pdb_files_scanned)} PDB mmCIFs`;

    $("tc-organic_all").textContent = fmtNum(s.total_non_buffer_graphs);
    $("tc-small_molecule").textContent = fmtNum(sm.graphs);
    $("tc-linear_peptide").textContent = fmtNum(lp.graphs);
    $("tc-cyclic_peptide").textContent = fmtNum(cp.graphs);
    $("tc-glycan").textContent = fmtNum(gl.graphs);
    $("tc-nucleic_oligo").textContent = fmtNum(nu.graphs);
    $("tc-buffer_ion").textContent = fmtNum(bu.graphs);
    $("tc-all").textContent = fmtNum(s.total_graphs);
  }

  function syncCategoryButtons() {
    for (const b of $("cat-bar").querySelectorAll(".tier-tab")) {
      b.classList.toggle("active", b.dataset.cat === state.cat);
    }
    for (const b of $("sidebar-cat-block").querySelectorAll(".seg-btn")) {
      b.classList.toggle("active", b.dataset.cat === state.cat);
    }
  }

  function updateHaVisual() {
    const lo = Math.max(1, Math.min(HA_LIMIT, state.haMin));
    const hi = Math.max(lo, Math.min(HA_LIMIT, state.haMax));
    $("ha-min").value = String(lo);
    $("ha-max").value = String(hi);
    $("ha-slider-min").value = String(lo);
    $("ha-slider-max").value = String(hi);
    const fill = $("ha-slider-fill");
    fill.style.left = `${((lo - 1) / (HA_LIMIT - 1)) * 100}%`;
    fill.style.width = `${((hi - lo) / (HA_LIMIT - 1)) * 100}%`;
    $("ha-readout").textContent = `${lo} – ${hi}`;

    // Sync prominent topbar HA <= 96 quick button
    const isLe96 = lo === 1 && hi === 96;
    const btn96 = $("btn-ha-le96");
    btn96.classList.toggle("active", isLe96);
    btn96.textContent = `HA ≤ 96: ${isLe96 ? "ON" : "OFF"}`;

    const curKey = `${lo},${hi}`;
    for (const btn of $("ha-mini-chips").querySelectorAll(".mini-chip")) {
      btn.classList.toggle("active", btn.dataset.ha === curKey);
    }
  }

  function renderHistogram(items) {
    const nBins = 26;
    const bins = new Array(nBins).fill(0);
    for (let i = 0; i < items.length; i++) {
      const bi = Math.min(nBins - 1, Math.floor(items[i].ha / 10));
      bins[bi]++;
    }
    const maxBin = Math.max(1, ...bins);
    $("ha-histogram").innerHTML = bins
      .map((cnt, i) => {
        const pct = cnt > 0 ? Math.max(7, Math.round((cnt / maxBin) * 100)) : 3;
        const lo = Math.max(1, i * 10);
        const hi = Math.min(HA_LIMIT, i * 10 + 9);
        return `<div class="hist-bar${cnt === 0 ? " empty" : ""}" data-lo="${lo}" data-hi="${hi}" style="height:${pct}%" title="Heavy atoms ${lo}–${hi}: ${cnt.toLocaleString()} graphs"></div>`;
      })
      .join("");
  }

  async function applyFiltersAndRender() {
    const pool = await getActivePool();
    const qTokens = state.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const out = [];

    for (let i = 0; i < pool.length; i++) {
      const it = pool[i];
      if (it.ha < state.haMin || it.ha > state.haMax) continue;
      if (state.ringMin !== null && it.mr < state.ringMin) continue;
      if (state.ringMax !== null && it.mr > state.ringMax) continue;
      if (state.receptor !== "all") {
        if (state.receptor === "cov") {
          if (!it.cov) continue;
        } else if (!it.bnd.includes(state.receptor)) {
          continue;
        }
      }
      if (state.method !== "all" && !it.meth.includes(state.method)) continue;
      if (state.maxRes !== null && (it.res === null || it.res === undefined || it.res > state.maxRes)) continue;
      if (state.cpOnly && !it.cp_id) continue;
      if (qTokens.length) {
        let ok = true;
        for (let k = 0; k < qTokens.length; k++) {
          if (!it._search.includes(qTokens[k])) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
      }
      out.push(it);
    }

    switch (state.sort) {
      case "ha_asc":
        out.sort((a, b) => a.ha - b.ha || b.np - a.np);
        break;
      case "ha_desc":
        out.sort((a, b) => b.ha - a.ha || b.np - a.np);
        break;
      case "pdbs_desc":
        out.sort((a, b) => b.np - a.np || a.ha - b.ha);
        break;
      case "mw_asc":
        out.sort((a, b) => a.mw - b.mw || b.np - a.np);
        break;
      case "ring_desc":
        out.sort((a, b) => b.mr - a.mr || b.np - a.np);
        break;
      case "res_asc":
        out.sort((a, b) => (a.res ?? 99) - (b.res ?? 99) || b.np - a.np);
        break;
      case "date_desc":
        out.sort((a, b) => (b.date || "").localeCompare(a.date || "") || b.np - a.np);
        break;
    }

    state.filtered = out;
    const total = out.length;
    const totalPages = Math.max(1, Math.ceil(total / state.pageSize));
    if (state.page > totalPages) state.page = totalPages;

    $("stat-matching").textContent = fmtNum(total);
    renderHistogram(out);

    const start = total === 0 ? 0 : (state.page - 1) * state.pageSize + 1;
    const end = Math.min(total, state.page * state.pageSize);
    $("result-summary").innerHTML =
      total === 0
        ? "No matching PDB molecules — try widening your filters."
        : `Showing <strong>${fmtNum(start)}–${fmtNum(end)}</strong> of <strong>${fmtNum(total)}</strong> unique 2D molecular graphs`;

    renderPagination($("pagination-top"), state.page, totalPages);
    renderPagination($("pagination-bottom"), state.page, totalPages);
    renderCards(out.slice((state.page - 1) * state.pageSize, state.page * state.pageSize));
  }

  function renderPagination(container, page, totalPages) {
    container.innerHTML = "";
    if (totalPages <= 1) return;

    const addBtn = (label, target, opts = {}) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "page-btn" + (opts.active ? " active" : "");
      b.textContent = label;
      if (opts.disabled) b.disabled = true;
      b.addEventListener("click", () => {
        state.page = target;
        applyFiltersAndRender();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
      container.appendChild(b);
    };

    const addEllipsis = () => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "page-btn";
      b.textContent = "…";
      b.title = "Jump to page number";
      b.addEventListener("click", () => {
        const inp = document.createElement("input");
        inp.type = "number";
        inp.min = "1";
        inp.max = String(totalPages);
        inp.placeholder = `1-${totalPages}`;
        inp.className = "page-jump-input";
        inp.inputMode = "numeric";
        const commit = () => {
          const v = parseInt(inp.value, 10);
          if (v >= 1 && v <= totalPages) {
            state.page = v;
            applyFiltersAndRender();
            window.scrollTo({ top: 0, behavior: "smooth" });
          } else {
            renderPagination(container, page, totalPages);
          }
        };
        inp.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") commit();
          if (ev.key === "Escape") renderPagination(container, page, totalPages);
        });
        inp.addEventListener("blur", commit);
        b.replaceWith(inp);
        inp.focus();
      });
      container.appendChild(b);
    };

    addBtn("‹ Prev", Math.max(1, page - 1), { disabled: page <= 1 });
    const pages = new Set([1, totalPages, page, page - 1, page + 1]);
    if (page <= 3) { pages.add(2); pages.add(3); pages.add(4); }
    if (page >= totalPages - 2) { pages.add(totalPages - 1); pages.add(totalPages - 2); pages.add(totalPages - 3); }
    const sorted = [...pages].filter((p) => p >= 1 && p <= totalPages).sort((a, b) => a - b);

    let prev = 0;
    for (const p of sorted) {
      if (prev && p - prev > 1) addEllipsis();
      addBtn(String(p), p, { active: p === page });
      prev = p;
    }
    addBtn("Next ›", Math.min(totalPages, page + 1), { disabled: page >= totalPages });
  }

  function renderCards(items) {
    const grid = $("cards-grid");
    grid.innerHTML = "";
    if (!items.length) {
      grid.innerHTML = `<div class="empty-state">No matching molecules found.</div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    const pendingSvgNodes = [];

    for (const it of items) {
      const card = document.createElement("article");
      card.className = "card";
      const cm = CAT_META[it.cat] || { label: it.cat, cls: "badge-neutral" };
      const repPdb = it.pdbs.length ? it.pdbs[0][0] : "";
      const ccdTag = it.ccd ? `<span class="card-ccd">${escHtml(it.ccd)}</span>` : (repPdb ? `<span class="card-ccd">${escHtml(repPdb)}</span>` : "");

      const badges = [`<span class="badge ${cm.cls}">${cm.label}</span>`];
      if (it.mr >= 12) badges.push(`<span class="badge badge-neutral">Macro ${it.mr}</span>`);
      if (it.cov) badges.push(`<span class="badge badge-cov">Covalent</span>`);
      if (it.cp_id) {
        const cpUrl = `${PDB_CP_ATLAS_URL}?q=${encodeURIComponent(it.cp_id)}&id=${encodeURIComponent(it.cp_id)}`;
        badges.push(`<a class="badge badge-cplink" href="${cpUrl}" title="Open ${escHtml(it.cp_id)} in PDB Cyclic Peptide Atlas" onclick="event.stopPropagation()">CP Atlas: ${escHtml(it.cp_id)} &#8599;</a>`);
      }

      const resStr = it.res !== null && it.res !== undefined ? `${Number(it.res).toFixed(2)} Å` : "";

      card.innerHTML = `
        <div class="card-top">
          <div class="card-id-wrap">
            <span class="card-id">${escHtml(it.id)}</span>
            ${ccdTag}
          </div>
          <span class="badge badge-neutral">${fmtNum(it.np)} PDB${it.np > 1 ? "s" : ""}</span>
        </div>
        <div class="card-svg">
          <span class="svg-placeholder">Rendering 2D...</span>
        </div>
        <div class="card-name" title="${escHtml(it.name)}">${escHtml(it.name)}</div>
        <div class="card-stats">
          <span>HA ${it.ha}</span>
          <span>${Math.round(it.mw)} Da</span>
          ${it.mr > 0 ? `<span>Ring ${it.mr}</span>` : ""}
          ${it.n_res > 1 ? `<span>${it.n_res} res</span>` : ""}
          ${resStr ? `<span>${resStr}</span>` : ""}
        </div>
        <div class="badge-row">${badges.join("")}</div>
      `;

      const svgBox = card.querySelector(".card-svg");
      const hTag = state.show2dH ? "allH" : "autoH";
      const cached = svgCache.get(`${it.id}:360x260:${hTag}`);
      if (cached) {
        svgBox.innerHTML = cached;
      } else {
        pendingSvgNodes.push([svgBox, it]);
      }

      card.addEventListener("click", () => openDetailModal(it));
      frag.appendChild(card);
    }
    grid.appendChild(frag);

    // Render 2D SVGs cleanly in small non-blocking requestAnimationFrame batches so UI stays 60fps on iPad!
    if (pendingSvgNodes.length) {
      const renderBatch = async () => {
        if (!RDKit) await initRDKitEngine();
        let idx = 0;
        const step = () => {
          const tStart = performance.now();
          while (idx < pendingSvgNodes.length && performance.now() - tStart < 18) {
            const [node, item] = pendingSvgNodes[idx++];
            if (!node.isConnected) return;
            const svg = render2DSvg(item, 360, 260);
            node.innerHTML = svg || `<span class="svg-placeholder">${escHtml(item.ccd || item.id)}</span>`;
          }
          if (idx < pendingSvgNodes.length) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      };
      renderBatch();
    }
  }

  // Detail Modal + Live RCSB ModelServer 3Dmol.js
  async function openDetailModal(it) {
    state.activeItem = it;
    $("detail-modal").classList.remove("hidden");
    document.body.style.overflow = "hidden";

    const cm = CAT_META[it.cat] || { label: it.cat, cls: "badge-neutral" };
    $("modal-title").textContent = `${it.id}${it.ccd ? " · " + it.ccd : ""}`;
    $("modal-badges").innerHTML = [
      `<span class="badge ${cm.cls}">${cm.label}</span>`,
      `<span class="badge badge-neutral">${fmtNum(it.np)} PDB${it.np > 1 ? "s" : ""}</span>`,
      it.ha <= 96 ? `<span class="badge badge-buf">HA ≤ 96</span>` : "",
      it.cov ? `<span class="badge badge-cov">Covalent</span>` : "",
    ].filter(Boolean).join("");

    // 2D depiction
    await initRDKitEngine();
    const svg = render2DSvg(it, 360, 260);
    $("modal-2d-box").innerHTML = svg || `<span class="svg-placeholder">2D unavailable</span>`;

    // PDB CP Atlas bridge
    const bridge = $("modal-cp-bridge");
    if (it.cp_id) {
      const cpUrl = `${PDB_CP_ATLAS_URL}?q=${encodeURIComponent(it.cp_id)}&id=${encodeURIComponent(it.cp_id)}`;
      bridge.classList.remove("hidden");
      bridge.innerHTML = `<span><strong>Confirmed Entry in PDB Cyclic Peptide Atlas:</strong></span><a class="btn btn-sm btn-switcher-cp" href="${cpUrl}">Open ${escHtml(it.cp_id)} in PDB CP Atlas &#8599;</a>`;
    } else {
      bridge.classList.add("hidden");
    }

    const bndLabels = [];
    if (it.bnd.includes("P")) bndLabels.push("Protein");
    if (it.bnd.includes("D")) bndLabels.push("DNA");
    if (it.bnd.includes("R")) bndLabels.push("RNA");
    if (it.bnd.includes("U") && !bndLabels.length) bndLabels.push("Unbound / Standalone");

    const meta = [
      ["Name", it.name || "—", true],
      ["CCD Component ID", it.ccd ? `<a href="https://www.rcsb.org/ligand/${encodeURIComponent(it.ccd)}" target="_blank" rel="noopener">${escHtml(it.ccd)} &#8599;</a>` : "Multi-residue / Polymer", false],
      ["InChIKey-14", escHtml(it.ik14 || "—"), false],
      ["Heavy Atoms / MW", `${it.ha} HA · ${it.mw} Da`, false],
      ["Rings / Max Ring / Amides", `${it.nr} rings · Max ${it.mr} · ${it.na} amides`, false],
      ["Residues / Receptor Context", `${it.n_res} res · ${bndLabels.join(", ") || "—"}`, false],
      ["Methods / Best Res", `${it.meth.split("").map((m) => METH_LABEL[m] || m).join(", ") || "—"} · ${it.res != null ? it.res + " Å" : "—"}`, false],
    ];
    $("modal-meta-grid").innerHTML = meta
      .map(([k, v, full]) => `<div class="meta-item${full ? " full" : ""}"><span class="meta-k">${escHtml(k)}</span><span class="meta-v">${full ? escHtml(v) : v}</span></div>`)
      .join("");
    $("modal-smiles").textContent = it.smi || "—";

    // PDB conformation selector & table
    const sel = $("pdb-select");
    sel.innerHTML = "";
    const tbody = $("pdbs-tbody");
    tbody.innerHTML = "";
    const pdbs = it.pdbs || [];
    $("pdbs-heading").textContent = `Top Deposited PDB Conformations (showing ${pdbs.length} of ${fmtNum(it.np)} total PDBs)`;

    pdbs.forEach((inst, idx) => {
      const [pdb, asym, auth, seq, res, meth, date] = inst;
      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = `${pdb} · asym ${asym} (chain ${auth}${seq ? " #" + seq : ""}) · ${METH_LABEL[meth] || meth} · ${res != null ? res + " Å" : "—"} · ${date || ""}`;
      sel.appendChild(opt);

      const tr = document.createElement("tr");
      tr.className = "copy-row";
      tr.dataset.idx = String(idx);
      tr.innerHTML = `
        <td class="mono"><strong>${escHtml(pdb)}</strong></td>
        <td class="mono">${escHtml(asym)} / ${escHtml(auth)}${seq ? " #" + escHtml(seq) : ""}</td>
        <td>${escHtml(METH_LABEL[meth] || meth)}</td>
        <td class="mono">${res != null ? Number(res).toFixed(2) + " Å" : "—"}</td>
        <td class="mono">${escHtml(date || "—")}</td>
        <td><a href="https://www.rcsb.org/structure/${encodeURIComponent(pdb)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">RCSB &#8599;</a></td>
      `;
      tr.addEventListener("click", () => {
        sel.value = String(idx);
        loadRcsb3D(idx);
      });
      tbody.appendChild(tr);
    });

    if (pdbs.length) {
      await loadRcsb3D(0);
    } else {
      $("viewer-loading").classList.add("hidden");
    }
  }

  async function loadRcsb3D(idx, _tried = 0) {
    const it = state.activeItem;
    if (!it || !it.pdbs[idx]) return;
    const inst = it.pdbs[idx];
    state.activeInst = inst;
    const [pdb, asym, auth, seq, res, meth] = inst;

    for (const tr of $("pdbs-tbody").querySelectorAll("tr.copy-row")) {
      tr.classList.toggle("active", Number(tr.dataset.idx) === idx);
    }

    $("viewer-loading").textContent = `Fetching ${pdb} (asym ${asym}) 3D coordinates from RCSB ModelServer...`;
    $("viewer-loading").classList.remove("hidden");

    const endpoint = state.showPocket ? "residueSurroundings" : "atoms";
    const qs = new URLSearchParams({
      label_asym_id: asym,
      encoding: "cif",
      copy_all_categories: "false",
    });
    if (state.showPocket) qs.set("radius", "5");

    const url = `https://models.rcsb.org/v1/${encodeURIComponent(pdb)}/${endpoint}?${qs.toString()}`;
    try {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`RCSB HTTP ${resp.status}`);
      const cifText = await resp.text();
      if (!cifText || !cifText.includes("_atom_site.")) throw new Error("Empty mmCIF response");
      state.selectedModel = null;
      state.availableModels = [];
      state.lastCifData = { cifText, format: "cif", inst };
      render3DViewer(cifText, "cif", inst);
    } catch (err) {
      // If a brand-new or unindexed PDB entry returns empty on ModelServer, auto-try the next crystal conformation
      if (_tried < 3 && idx + 1 < it.pdbs.length) {
        $("pdb-select").value = String(idx + 1);
        return loadRcsb3D(idx + 1, _tried + 1);
      }
      // Fallback to ideal CCD SDF from RCSB for single-CCD ligands
      if (it.ccd) {
        try {
          const r2 = await fetch(`https://files.rcsb.org/ligands/download/${encodeURIComponent(it.ccd)}_ideal.sdf`);
          if (r2.ok) {
            const sdfText = await r2.text();
            state.lastCifData = { cifText: sdfText, format: "sdf", inst };
            render3DViewer(sdfText, "sdf", inst);
            $("viewer-3d-meta").textContent = `Showing RCSB ideal 3D conformer for CCD ${it.ccd} (fallback from ${pdb})`;
            return;
          }
        } catch {
          // ignore
        }
      }
      $("viewer-loading").textContent = `Could not fetch 3D from RCSB (${err.message}).`;
    }
  }

  function tokenizeCifLine(line) {
    const out = [];
    const re = /'([^']*)'|"([^"]*)"|(\S+)/g;
    let m;
    while ((m = re.exec(line)) !== null) {
      out.push(m[1] ?? m[2] ?? m[3]);
    }
    return out;
  }

  /**
   * Deduplicate alternate conformers (label_alt_id -> highest-occupancy single conformer),
   * restrict to Model 1, and optionally strip or keep hydrogen atoms (H/D/T) cleanly
   * before passing live RCSB ModelServer mmCIF into 3Dmol.js!
   */
  function cleanMmCifForViewer(cifText, { showH = false, showAllAltlocs = false, targetModel = null } = {}) {
    const lines = cifText.split(/\r?\n/);
    const out = [];
    let i = 0;
    let hasAltlocs = false;
    let nHydrogensTotal = 0;
    let chosenAlts = new Set();
    let modelNums = [];
    let activeModel = null;

    while (i < lines.length) {
      const trimmed = lines[i].trim();
      if (trimmed === "loop_" && i + 1 < lines.length && lines[i + 1].trim().startsWith("_atom_site.")) {
        out.push(lines[i]);
        i++;
        const cols = [];
        while (i < lines.length && lines[i].trim().startsWith("_atom_site.")) {
          cols.push(lines[i].trim());
          out.push(lines[i]);
          i++;
        }
        const colIdx = (name) => cols.indexOf(`_atom_site.${name}`);
        const iElem = colIdx("type_symbol");
        const iAtom = colIdx("label_atom_id");
        const iAlt = colIdx("label_alt_id");
        const iAsym = colIdx("label_asym_id");
        const iLseq = colIdx("label_seq_id");
        const iAseq = colIdx("auth_seq_id");
        const iIns = colIdx("pdbx_PDB_ins_code");
        const iOcc = colIdx("occupancy");
        const iModel = colIdx("pdbx_PDB_model_num");

        const atomRows = [];
        while (i < lines.length) {
          const lt = lines[i].trim();
          if (!lt || lt === "#" || lt === "loop_" || lt.startsWith("_") || lt.startsWith("data_")) break;
          atomRows.push({ raw: lines[i], toks: tokenizeCifLine(lt) });
          i++;
        }

        // 1. Discover ALL distinct models in this mmCIF and keep ONLY the selected single model
        const seenModels = new Set();
        const orderedModels = [];
        if (iModel >= 0) {
          for (const r of atomRows) {
            const mv = r.toks[iModel];
            if (mv && !seenModels.has(mv)) {
              seenModels.add(mv);
              orderedModels.push(mv);
            }
          }
        }
        modelNums = orderedModels;
        activeModel = (targetModel && seenModels.has(String(targetModel)))
          ? String(targetModel)
          : (orderedModels.length ? orderedModels[0] : null);

        const m1Rows = [];
        for (const r of atomRows) {
          if (iModel >= 0 && activeModel !== null && r.toks[iModel] !== activeModel) continue;
          m1Rows.push(r);
        }

        // 2. Track whether multiple altlocs exist & pick highest-occupancy altloc per atom key
        const bestByKey = new Map();
        const keptRows = [];
        for (const r of m1Rows) {
          const toks = r.toks;
          const el = iElem >= 0 ? (toks[iElem] || "").toUpperCase() : "";
          const isH = el === "H" || el === "D" || el === "T";
          if (isH) nHydrogensTotal++;
          if (isH && !showH) continue;

          const altRaw = iAlt >= 0 ? toks[iAlt] : ".";
          const alt = altRaw === "." || altRaw === "?" ? "" : altRaw;
          if (alt) hasAltlocs = true;

          if (showAllAltlocs) {
            keptRows.push(r.raw);
            continue;
          }

          const occ = iOcc >= 0 ? (parseFloat(toks[iOcc]) || 1.0) : 1.0;
          const key = [
            iAsym >= 0 ? toks[iAsym] : "",
            iLseq >= 0 ? toks[iLseq] : "",
            iAseq >= 0 ? toks[iAseq] : "",
            iIns >= 0 ? toks[iIns] : "",
            iAtom >= 0 ? toks[iAtom] : "",
          ].join("|");

          const prev = bestByKey.get(key);
          if (!prev) {
            bestByKey.set(key, { raw: r.raw, occ, alt });
          } else {
            const better =
              (alt === "" && prev.alt !== "") ||
              (alt !== "" && prev.alt !== "" && (occ > prev.occ + 1e-4 || (Math.abs(occ - prev.occ) <= 1e-4 && alt < prev.alt)));
            if (better) {
              bestByKey.set(key, { raw: r.raw, occ, alt });
            }
          }
        }

        if (showAllAltlocs) {
          for (const raw of keptRows) out.push(raw);
        } else {
          for (const v of bestByKey.values()) {
            if (v.alt) chosenAlts.add(v.alt);
            out.push(v.raw);
          }
        }
        continue;
      }
      out.push(lines[i]);
      i++;
    }

    return {
      cif: out.join("\n"),
      hasAltlocs,
      chosenAlts: [...chosenAlts].sort(),
      nHydrogensTotal,
      modelNums,
      activeModel,
    };
  }

  function syncNmrModelBar(modelNums, activeModel) {
    state.availableModels = modelNums || [];
    state.selectedModel = activeModel;
    const bar = $("nmr-model-bar");
    if (!bar) return;
    if (!modelNums || modelNums.length <= 1) {
      bar.classList.add("hidden");
      return;
    }
    bar.classList.remove("hidden");
    const sel = $("model-select");
    const needRebuild = sel.options.length !== modelNums.length || sel.dataset.sig !== modelNums.join(",");
    if (needRebuild) {
      sel.innerHTML = "";
      sel.dataset.sig = modelNums.join(",");
      for (let idx = 0; idx < modelNums.length; idx++) {
        const mn = modelNums[idx];
        const opt = document.createElement("option");
        opt.value = mn;
        opt.textContent = `Model ${mn} / ${modelNums.length}`;
        sel.appendChild(opt);
      }
    }
    sel.value = String(activeModel);
    const curPos = modelNums.indexOf(String(activeModel));
    $("btn-model-prev").disabled = curPos <= 0;
    $("btn-model-next").disabled = curPos >= modelNums.length - 1;
    $("nmr-model-hint").textContent = `${modelNums.length} models · showing Model ${activeModel} only`;
  }

  function render3DViewer(dataText, format, inst) {
    const el = $("viewer-3d");
    if (!window.$3Dmol) {
      $("viewer-loading").textContent = "3Dmol.js unavailable.";
      return;
    }
    if (!state.viewer3d) {
      state.viewer3d = window.$3Dmol.createViewer(el, { backgroundColor: "#070d19" });
    }
    const v = state.viewer3d;
    v.clear();

    const [pdb, asym, auth, seq, res, meth] = inst;
    let modelText = dataText;
    let cifInfo = { hasAltlocs: false, chosenAlts: [], nHydrogensTotal: 0, modelNums: [], activeModel: null };
    if (format === "cif") {
      cifInfo = cleanMmCifForViewer(dataText, {
        showH: state.show3dH,
        showAllAltlocs: state.showAllAltlocs,
        targetModel: state.selectedModel,
      });
      modelText = cifInfo.cif;
    }
    syncNmrModelBar(cifInfo.modelNums, cifInfo.activeModel);

    const altBtn = $("btn-3d-altloc");
    if (altBtn) {
      altBtn.classList.toggle("hidden", !cifInfo.hasAltlocs);
      altBtn.classList.toggle("active", state.showAllAltlocs);
      altBtn.textContent = state.showAllAltlocs
        ? "Altloc: All"
        : `Altloc: Best${cifInfo.chosenAlts.length ? " (" + cifInfo.chosenAlts.join("/") + ")" : ""}`;
    }

    const m = v.addModel(modelText, format);

    const ligandStyle =
      state.style3d === "stick"
        ? { stick: { radius: 0.18, colorscheme: "Jmol" } }
        : state.style3d === "ballstick"
          ? { stick: { radius: 0.13, colorscheme: "Jmol" }, sphere: { scale: 0.27, colorscheme: "Jmol" } }
          : { sphere: { scale: 0.68, colorscheme: "Jmol" } };

    if (state.showPocket && format === "cif") {
      // Render surrounding pocket gently in translucent sticks/cartoon and emphasize target chain/ligand
      m.setStyle({}, { stick: { radius: 0.08, color: "#64748b", opacity: 0.65 }, cartoon: { color: "#334155", opacity: 0.45 } });
      m.setStyle({ chain: auth }, ligandStyle);
      m.setStyle({ hetflag: true, chain: auth }, ligandStyle);
      // Highlight metals/ions in pocket
      m.setStyle({ elem: ["MG", "ZN", "CA", "FE", "MN", "CU", "NA", "K", "NI", "CO"] }, { sphere: { scale: 0.48, color: "#fb923c" } });
      if (!state.show3dH) {
        m.setStyle({ elem: "H" }, { hidden: true });
      }
      v.zoomTo({ chain: auth });
    } else {
      if (state.activeItem && state.activeItem.ha === 1) {
        m.setStyle({}, { sphere: { scale: 0.8, colorscheme: "Jmol" } });
      } else {
        m.setStyle({}, ligandStyle);
      }
      if (!state.show3dH) {
        m.setStyle({ elem: "H" }, { hidden: true });
      }
      v.zoomTo();
    }

    v.resize();
    v.render();
    v.spin(state.spin3d ? "y" : false);
    $("viewer-loading").classList.add("hidden");

    const modelNote = cifInfo.modelNums && cifInfo.modelNums.length > 1
      ? ` · Model ${cifInfo.activeModel}/${cifInfo.modelNums.length}`
      : "";
    const altNote = cifInfo.hasAltlocs
      ? (state.showAllAltlocs ? " · Showing ALL altlocs" : ` · Deduplicated to highest-occ altloc (${cifInfo.chosenAlts.join("/") || "A"})`)
      : "";
    const hNote = cifInfo.nHydrogensTotal > 0
      ? (state.show3dH ? ` · ${cifInfo.nHydrogensTotal} H shown` : ` · ${cifInfo.nHydrogensTotal} H hidden`)
      : " · No deposited H";
    $("viewer-overlay-note").textContent = `${pdb} · asym ${asym} (chain ${auth})${modelNote} · ${state.activeItem.ha} HA`;
    $("viewer-3d-meta").textContent =
      `Live RCSB ModelServer 3D · ${pdb} (${METH_LABEL[meth] || meth}${res != null ? ", " + res + " Å" : ""}) · ` +
      (state.showPocket ? "5 Å binding pocket" : "Isolated molecule") + modelNote + altNote + hNote;
  }

  function closeDetailModal() {
    $("detail-modal").classList.add("hidden");
    document.body.style.overflow = "";
    if (state.viewer3d) {
      state.viewer3d.spin(false);
      state.spin3d = false;
      $("btn-3d-spin").classList.remove("active");
    }
  }

  function setHaRange(lo, hi, immediate = true) {
    let loN = Math.max(1, Math.min(HA_LIMIT, parseInt(lo, 10) || 1));
    let hiN = Math.max(1, Math.min(HA_LIMIT, hi === "" || hi === null || hi === undefined ? HA_LIMIT : (parseInt(hi, 10) || HA_LIMIT)));
    if (loN > hiN) [loN, hiN] = [hiN, loN];
    state.haMin = loN;
    state.haMax = hiN;
    state.page = 1;
    updateHaVisual();
    if (immediate) applyFiltersAndRender();
  }

  function resetAllFilters() {
    state.cat = "organic_all";
    state.q = "";
    state.haMin = 1;
    state.haMax = HA_LIMIT;
    state.ringMin = null;
    state.ringMax = null;
    state.receptor = "all";
    state.method = "all";
    state.maxRes = null;
    state.cpOnly = false;
    state.sort = "ha_asc";
    state.page = 1;

    $("search-input").value = "";
    $("ring-min").value = "";
    $("ring-max").value = "";
    $("receptor-select").value = "all";
    $("method-select").value = "all";
    $("max-res-input").value = "";
    $("cp-atlas-only-check").checked = false;
    $("sort-select").value = "ha_asc";
    updateHaVisual();
    syncCategoryButtons();
    setActiveChip("organic_all");
    applyFiltersAndRender();
  }

  function setActiveChip(name) {
    for (const c of $("preset-chips").querySelectorAll(".chip")) {
      c.classList.toggle("active", c.dataset.preset === name);
    }
  }

  function applyPreset(name) {
    state.q = "";
    state.haMin = 1;
    state.haMax = HA_LIMIT;
    state.ringMin = null;
    state.ringMax = null;
    state.receptor = "all";
    state.method = "all";
    state.maxRes = null;
    state.cpOnly = false;
    state.page = 1;
    $("search-input").value = "";
    $("ring-min").value = "";
    $("ring-max").value = "";
    $("receptor-select").value = "all";
    $("method-select").value = "all";
    $("max-res-input").value = "";
    $("cp-atlas-only-check").checked = false;

    if (name === "organic_all") {
      state.cat = "organic_all";
    } else if (name === "ha_le96") {
      state.cat = "organic_all";
      state.haMin = 1;
      state.haMax = 96;
    } else if (name === "macrocycles") {
      state.cat = "organic_all";
      state.ringMin = 12;
      $("ring-min").value = "12";
    } else if (name === "covalent") {
      state.cat = "organic_all";
      state.receptor = "cov";
      $("receptor-select").value = "cov";
    } else if (CAT_NAMES.includes(name)) {
      state.cat = name;
    }

    updateHaVisual();
    syncCategoryButtons();
    setActiveChip(name);
    closeDrawer();
    applyFiltersAndRender();
  }

  function openDrawer() {
    $("sidebar").classList.add("open");
    $("drawer-backdrop").classList.remove("hidden");
  }
  function closeDrawer() {
    $("sidebar").classList.remove("open");
    $("drawer-backdrop").classList.add("hidden");
  }

  function bindEvents() {
    // Prominent one-click HA <= 96 quick toggle button in topbar!
    $("btn-ha-le96").addEventListener("click", () => {
      if (state.haMin === 1 && state.haMax === 96) {
        setHaRange(1, HA_LIMIT, true);
      } else {
        setHaRange(1, 96, true);
      }
    });

    // Bold Ring toggle (synced across topbar + modal)
    const setBoldRing = (on) => {
      state.boldRing = !!on;
      document.body.classList.toggle("bold-ring", state.boldRing);
      const txt = `Bold Ring: ${state.boldRing ? "ON" : "OFF"}`;
      for (const id of ["btn-bold-ring", "btn-modal-bold-ring"]) {
        const b = $(id);
        if (b) {
          b.classList.toggle("active", state.boldRing);
          b.textContent = txt;
        }
      }
    };
    $("btn-bold-ring").addEventListener("click", () => setBoldRing(!state.boldRing));
    $("btn-modal-bold-ring").addEventListener("click", () => setBoldRing(!state.boldRing));

    // 2D Hydrogen Display Toggle (Auto skeletal vs All explicit H)
    $("btn-2d-h").addEventListener("click", () => {
      state.show2dH = !state.show2dH;
      $("btn-2d-h").classList.toggle("active", state.show2dH);
      $("btn-2d-h").textContent = `2D H: ${state.show2dH ? "All" : "Auto"}`;
      // Re-render current page cards & modal 2D cleanly
      const start = (state.page - 1) * state.pageSize;
      renderCards(state.filtered.slice(start, start + state.pageSize));
      if (state.activeItem && !$("detail-modal").classList.contains("hidden")) {
        const svg = render2DSvg(state.activeItem, 360, 260);
        $("modal-2d-box").innerHTML = svg || `<span class="svg-placeholder">2D unavailable</span>`;
      }
    });

    // Drawer
    $("btn-mobile-filters").addEventListener("click", openDrawer);
    $("btn-close-drawer").addEventListener("click", closeDrawer);
    $("drawer-backdrop").addEventListener("click", closeDrawer);

    // Category tabs + sidebar segmented switcher
    const selectCat = (cat) => {
      state.cat = cat;
      state.page = 1;
      syncCategoryButtons();
      applyFiltersAndRender();
    };
    $("cat-bar").addEventListener("click", (ev) => {
      const b = ev.target.closest(".tier-tab");
      if (b) selectCat(b.dataset.cat);
    });
    $("sidebar-cat-block").addEventListener("click", (ev) => {
      const b = ev.target.closest(".seg-btn");
      if (b) selectCat(b.dataset.cat);
    });

    $("preset-chips").addEventListener("click", (ev) => {
      const c = ev.target.closest(".chip");
      if (c) applyPreset(c.dataset.preset);
    });
    $("btn-reset").addEventListener("click", resetAllFilters);

    // Search
    let sTimer = null;
    $("search-input").addEventListener("input", (ev) => {
      state.q = ev.target.value;
      state.page = 1;
      clearTimeout(sTimer);
      sTimer = setTimeout(applyFiltersAndRender, 180);
    });

    // Heavy Atoms inputs (apply on Enter / change so typing is never interrupted), sliders, mini-chips, histogram
    let haTimer = null;
    const debounceHa = () => {
      clearTimeout(haTimer);
      haTimer = setTimeout(applyFiltersAndRender, 120);
    };
    const commitHaInputs = () => {
      setHaRange($("ha-min").value.trim(), $("ha-max").value.trim(), true);
    };
    for (const id of ["ha-min", "ha-max"]) {
      $(id).addEventListener("change", commitHaInputs);
      $(id).addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          commitHaInputs();
        }
      });
    }
    $("ha-slider-min").addEventListener("input", () => {
      let lo = Number($("ha-slider-min").value) || 1;
      const hi = Number($("ha-slider-max").value) || HA_LIMIT;
      if (lo > hi) lo = hi;
      setHaRange(lo, hi, false);
      debounceHa();
    });
    $("ha-slider-max").addEventListener("input", () => {
      const lo = Number($("ha-slider-min").value) || 1;
      let hi = Number($("ha-slider-max").value) || HA_LIMIT;
      if (hi < lo) hi = lo;
      setHaRange(lo, hi, false);
      debounceHa();
    });
    $("ha-mini-chips").addEventListener("click", (ev) => {
      const b = ev.target.closest(".mini-chip[data-ha]");
      if (!b) return;
      const [lo, hi] = b.dataset.ha.split(",");
      setHaRange(lo, hi, true);
    });
    $("ha-histogram").addEventListener("click", (ev) => {
      const bar = ev.target.closest(".hist-bar:not(.empty)");
      if (!bar) return;
      setHaRange(bar.dataset.lo, bar.dataset.hi, true);
    });

    // Ring filters (apply on Enter / change)
    const syncRing = () => {
      const r1 = $("ring-min").value.trim();
      const r2 = $("ring-max").value.trim();
      state.ringMin = r1 === "" ? null : Number(r1);
      state.ringMax = r2 === "" ? null : Number(r2);
      state.page = 1;
      applyFiltersAndRender();
    };
    for (const id of ["ring-min", "ring-max"]) {
      $(id).addEventListener("change", syncRing);
      $(id).addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          syncRing();
        }
      });
    }
    $("ring-mini-chips").addEventListener("click", (ev) => {
      const b = ev.target.closest(".mini-chip[data-ring]");
      if (!b) return;
      const [lo, hi] = b.dataset.ring.split(",");
      $("ring-min").value = lo;
      $("ring-max").value = hi;
      state.ringMin = lo === "" ? null : Number(lo);
      state.ringMax = hi === "" ? null : Number(hi);
      state.page = 1;
      applyFiltersAndRender();
    });

    $("receptor-select").addEventListener("change", (ev) => {
      state.receptor = ev.target.value;
      state.page = 1;
      applyFiltersAndRender();
    });
    $("method-select").addEventListener("change", (ev) => {
      state.method = ev.target.value;
      state.page = 1;
      applyFiltersAndRender();
    });
    const commitMaxRes = () => {
      const v = $("max-res-input").value.trim();
      state.maxRes = v === "" ? null : Number(v);
      state.page = 1;
      applyFiltersAndRender();
    };
    $("max-res-input").addEventListener("change", commitMaxRes);
    $("max-res-input").addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        commitMaxRes();
      }
    });
    $("cp-atlas-only-check").addEventListener("change", (ev) => {
      state.cpOnly = ev.target.checked;
      state.page = 1;
      applyFiltersAndRender();
    });
    $("sort-select").addEventListener("change", (ev) => {
      state.sort = ev.target.value;
      state.page = 1;
      applyFiltersAndRender();
    });
    $("pagesize-select").addEventListener("change", (ev) => {
      state.pageSize = Number(ev.target.value) || 48;
      state.page = 1;
      applyFiltersAndRender();
    });

    // Modal controls
    $("btn-close-modal").addEventListener("click", closeDetailModal);
    $("modal-backdrop").addEventListener("click", closeDetailModal);
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && !$("detail-modal").classList.contains("hidden")) closeDetailModal();
    });
    $("pdb-select").addEventListener("change", (ev) => loadRcsb3D(Number(ev.target.value) || 0));
    const switchModel = (mn) => {
      state.selectedModel = String(mn);
      if (state.lastCifData) render3DViewer(state.lastCifData.cifText, state.lastCifData.format, state.lastCifData.inst);
    };
    $("model-select").addEventListener("change", (ev) => switchModel(ev.target.value));
    $("btn-model-prev").addEventListener("click", () => {
      const idx = state.availableModels.indexOf(String(state.selectedModel));
      if (idx > 0) switchModel(state.availableModels[idx - 1]);
    });
    $("btn-model-next").addEventListener("click", () => {
      const idx = state.availableModels.indexOf(String(state.selectedModel));
      if (idx >= 0 && idx < state.availableModels.length - 1) switchModel(state.availableModels[idx + 1]);
    });
    $("style-group").addEventListener("click", (ev) => {
      const b = ev.target.closest("button[data-style]");
      if (!b) return;
      state.style3d = b.dataset.style;
      for (const x of $("style-group").querySelectorAll("button")) x.classList.toggle("active", x === b);
      if (state.lastCifData) render3DViewer(state.lastCifData.cifText, state.lastCifData.format, state.lastCifData.inst);
    });
    $("btn-3d-pocket").addEventListener("click", () => {
      state.showPocket = !state.showPocket;
      $("btn-3d-pocket").classList.toggle("active", state.showPocket);
      $("btn-3d-pocket").textContent = `Pocket 5Å: ${state.showPocket ? "ON" : "OFF"}`;
      loadRcsb3D(Number($("pdb-select").value) || 0);
    });
    $("btn-3d-h").addEventListener("click", () => {
      state.show3dH = !state.show3dH;
      $("btn-3d-h").classList.toggle("active", state.show3dH);
      $("btn-3d-h").textContent = `3D H: ${state.show3dH ? "ON" : "OFF"}`;
      if (state.lastCifData) render3DViewer(state.lastCifData.cifText, state.lastCifData.format, state.lastCifData.inst);
    });
    $("btn-3d-altloc").addEventListener("click", () => {
      state.showAllAltlocs = !state.showAllAltlocs;
      if (state.lastCifData) render3DViewer(state.lastCifData.cifText, state.lastCifData.format, state.lastCifData.inst);
    });
    $("btn-3d-spin").addEventListener("click", () => {
      state.spin3d = !state.spin3d;
      $("btn-3d-spin").classList.toggle("active", state.spin3d);
      if (state.viewer3d) state.viewer3d.spin(state.spin3d ? "y" : false);
    });
    $("btn-3d-reset").addEventListener("click", () => {
      if (state.viewer3d) {
        state.viewer3d.zoomTo();
        state.viewer3d.render();
      }
    });
    $("btn-copy-smiles").addEventListener("click", async () => {
      const smi = $("modal-smiles").textContent;
      if (!smi || smi === "—") return;
      try {
        await navigator.clipboard.writeText(smi);
        $("btn-copy-smiles").textContent = "Copied!";
        setTimeout(() => { $("btn-copy-smiles").textContent = "Copy SMILES"; }, 1400);
      } catch {
        $("btn-copy-smiles").textContent = "Copy failed";
      }
    });
  }

  async function boot() {
    bindEvents();
    updateHaVisual();
    // Kick off RDKit WASM loading in parallel with summary.json!
    initRDKitEngine();
    try {
      state.summary = await fetchJsonWithRetry("data/summary.json", 3);
      renderSummaryStats();

      // Support URL params like ?ha_max=96&cat=small_molecule&q=ATP
      const params = new URLSearchParams(window.location.search);
      if (params.has("cat")) state.cat = params.get("cat");
      if (params.has("ha_min")) state.haMin = Math.max(1, Number(params.get("ha_min")) || 1);
      if (params.has("ha_max")) state.haMax = Math.min(HA_LIMIT, Number(params.get("ha_max")) || HA_LIMIT);
      if (params.has("q")) {
        state.q = params.get("q") || "";
        $("search-input").value = state.q;
      }
      updateHaVisual();
      syncCategoryButtons();
      await applyFiltersAndRender();
      $("loading-banner").classList.add("hidden");
    } catch (err) {
      $("loading-banner").textContent = `Error loading PDB Small 256 Atlas: ${err.message}`;
    }
  }

  boot();
})();
