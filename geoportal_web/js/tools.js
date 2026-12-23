/**
 * Ferramentas de SIG do Geoportal de Matinhos
 * - Janela lateral direita unificada (Busca Avançada, Coordenadas, Medir Distância,
 *   Medir Área, Desenhar/Anotar/Exportar, Imprimir Mapa, GPS, Visão Inicial,
 *   Mini-mapa, Modo Escuro e Tela Cheia).
 * - Motor próprio de Desenho e Anotação sobre Leaflet (Linha, Polígono, Retângulo,
 *   Círculo, Marcador e Texto) sem dependência da barra oculta do Leaflet.draw.
 * - Diferenciação imediata entre Acesso Público e Servidor Municipal.
 */
const GeoTools = (() => {
    const state = {
        panel: null,
        restrictedIds: new Set(),
        restrictedCasingLayers: new Map(),
        restrictedGroupEl: null,
        restrictedLoadSeq: 0,
        restrictedDefsById: new Map(),
        restrictedActive: new Set(),
        restrictedZoomHooked: false,
        restrictedFilePromises: new Map(),
        restrictedLayerPromises: new Map(),
        drawnItems: null,
        drawnList: [],
        drawnRedoStack: [],
        drawSeq: 1,
        drawMode: null, // 'line' | 'polygon' | 'rect' | 'circle' | 'marker' | 'text' | null
        drawPts: [],
        drawRedoPts: [],
        drawVerts: null,
        drawLiveDims: null,
        drawnDimsGroup: null,
        drawPreview: null,
        drawColor: '#e63946',
        snapOn: true,
        snapMode: 'both',
        snapTol: 18,
        activeSnap: null,
        snapMarker: null,
        snapBadge: null,
        vertPick: null,
        extractGroup: null,
        extractRenderer: null,
        showVerts: true,
        vertexGroup: null,
        minimap: null,
        pickHandler: null,
        coordMarker: null,
        coordLotGroup: null,
        savedCoordLotsGroup: null,
        savedCoordLots: [],
        savedCoordSeq: 1,
        coordVertexCount: 4,
        showLotDims: false,
        lastLocatedLot: null,
        lastLocatedPoint: null,
        coordTab: 'lot',
        coordPickMode: null,
        coordPickPts: [],
        coordTempGroup: null,
        lastDetail: null
    };
    const $ = id => document.getElementById(id);
    const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const norm = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const SKIP_PROPS = new Set(['fid', 'color', 'Shape_Leng', 'Shape_Le_1', 'drn_pk', 'drn_pk_2']);
    const NAME_KEYS = ['Logradouro', 'nome_logradouro', 'cod_lote', 'Loteamento', 'Loteamento - Descrição', 'Layer', 'nome', 'Nome', 'NOME', 'name', 'Name', 'Inscrição', 'inscricao', 'Inscricao'];

    /* ---------- utilidades ---------- */
    function toast(msg, type = 'info', ms = 3500) {
        let box = $('toast-box');
        if (!box) { box = document.createElement('div'); box.id = 'toast-box'; box.className = 'toast-box'; document.body.appendChild(box); }
        const t = document.createElement('div');
        t.className = 'toast ' + type;
        t.textContent = msg;
        box.appendChild(t);
        requestAnimationFrame(() => t.classList.add('show'));
        setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, ms);
    }

    function featureName(props, def) {
        props = props || {};
        for (const k of NAME_KEYS) if (props[k] != null && String(props[k]).trim() !== '') return String(props[k]).replace(/\s+/g, ' ').trim();
        for (const [k, v] of Object.entries(props)) if (!SKIP_PROPS.has(k) && typeof v === 'string' && v.trim()) return v.trim();
        return (def && def.title) || 'Feição';
    }

    function isHiddenStaffPlantaLayer(id) {
        const el = $('layer-' + id);
        return !!(el && el.closest('#staff-plantas-host') && !(window.GeoAuth && GeoAuth.isStaff()));
    }

    function isStaffPlantaLayer(id) {
        const el = $('layer-' + id);
        return !!(el && el.closest('#group-plantas-card'));
    }

    function eachFeatureLayer(cb) {
        Object.entries(layersMap).forEach(([id, group]) => {
            if (!group || !group.eachLayer || isHiddenStaffPlantaLayer(id)) return;
            const isRestr = state.restrictedIds.has(id) || isStaffPlantaLayer(id);
            group.eachLayer(l => { if (l.feature) cb(l, id, isRestr); });
        });
    }

    function layerTitle(l, id) { return (l.layerDef && l.layerDef.title) || id; }

    function pointInRing(x, y, ring) {
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
            if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
        }
        return inside;
    }
    function pointInPolygon(x, y, rings) {
        if (!rings.length || !pointInRing(x, y, rings[0])) return false;
        for (let i = 1; i < rings.length; i++) if (pointInRing(x, y, rings[i])) return false;
        return true;
    }
    function pointInGeom(lat, lng, g) {
        if (!g) return false;
        if (g.type === 'Polygon') return pointInPolygon(lng, lat, g.coordinates);
        if (g.type === 'MultiPolygon') return g.coordinates.some(p => pointInPolygon(lng, lat, p));
        return false;
    }

    /** Inverso de toUTM22S (Newton com convergência sub-milimétrica < 0.1 mm). */
    function fromUTM22S(easting, northing) {
        let lat = (northing - 10000000) / 110574;
        let lon = -51 + (easting - 500000) / (111320 * Math.cos(lat * Math.PI / 180));
        for (let i = 0; i < 12; i++) {
            const u = toUTM22S(lat, lon);
            const curE = (typeof u.easting === 'number') ? u.easting : parseFloat(u.x);
            const curN = (typeof u.northing === 'number') ? u.northing : parseFloat(u.y);
            const dx = easting - curE;
            const dy = northing - curN;
            lat += dy / 110574;
            lon += dx / (111320 * Math.cos(lat * Math.PI / 180));
            if (Math.abs(dx) < 0.0001 && Math.abs(dy) < 0.0001) break;
        }
        return { lat, lng: lon };
    }

    const fmtDist = m => m >= 1000 ? (m / 1000).toFixed(3) + ' km' : m.toFixed(2) + ' m';
    const fmtArea = a => a >= 10000 
        ? `${(a / 10000).toFixed(4)} ha (${a.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} m²)` 
        : `${a.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} m²`;

    function calcPerimeter(geometry) {
        if (!geometry || !geometry.coordinates) return 0;
        let rings = [];
        if (geometry.type === 'Polygon') {
            rings = geometry.coordinates;
        } else if (geometry.type === 'MultiPolygon') {
            geometry.coordinates.forEach(poly => poly.forEach(r => rings.push(r)));
        } else if (geometry.type === 'LineString') {
            rings = [geometry.coordinates];
        } else if (geometry.type === 'MultiLineString') {
            rings = geometry.coordinates;
        }
        if (!rings.length) return 0;

        let totalP = 0;
        rings.forEach(ring => {
            if (!ring || ring.length < 2) return;
            const n = ring.length;
            const utm = ring.map(c => toUTM22S(c[1], c[0]));
            for (let i = 0; i < n - 1; i++) {
                totalP += Math.hypot(utm[i + 1].easting - utm[i].easting, utm[i + 1].northing - utm[i].northing);
            }
        });
        return totalP;
    }

    function download(name, text, mime) {
        const blob = new Blob([text], { type: mime });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    }

    function copyText(text) {
        const done = () => toast('Copiado: ' + text, 'ok');
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => toast('Não foi possível copiar.', 'err'));
        else { const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); done(); } catch (e) { toast('Não foi possível copiar.', 'err'); } ta.remove(); }
    }

    /* ---------- JANELA LATERAL DIREITA E PAINÉIS FLUTUANTES ---------- */
    const PANELS = {
        search: { icon: 'fa-magnifying-glass-location', label: 'Busca Avançada', title: 'Busca Avançada', build: buildSearchPanel },
        coords: { icon: 'fa-location-crosshairs', label: 'Buscar Coordenadas', title: 'Buscar Coordenadas / Localizar Lote', build: buildCoordsPanel, onClose: stopPick },
        draw:   { icon: 'fa-pen-ruler', label: 'Desenhar no Mapa', title: 'Desenhar, Anotar e Exportar', build: buildDrawPanel, onOpen: onDrawPanelOpen, onClose: stopActiveDraw },
        verts:  { icon: 'fa-vector-square', label: 'Extrair Vértices', title: 'Extrair Vértices das Camadas', build: buildVertsPanel, onOpen: fillLayerSelect, onClose: stopVertPick },
        print:  { icon: 'fa-print', label: 'Imprimir Mapa', title: 'Croqui de Impressão Interativo / PDF', build: buildPrintPanel, onOpen: onPrintPanelOpen, onClose: onPrintPanelClose },
        historico: { icon: 'fa-clock-rotate-left', label: 'Histórico de Uso', title: 'Histórico de Uso dos Servidores (somente administrador)', build: buildUsagePanel, onOpen: loadUsage }
    };

    /* ---------- HISTÓRICO DE USO (somente administrador) ---------- */
    function syncAdminUI() {
        const b = $('dock-historico');
        const admin = !!(window.GeoAuth && GeoAuth.isAdmin());
        if (b) b.style.display = admin ? '' : 'none';
        if (!admin && state.panel === 'historico') closePanel();
    }

    function buildUsagePanel(body) {
        body.innerHTML = `
            <div class="tp-hint">Registro das funções utilizadas pelos servidores logados. Visível somente para o administrador.</div>
            <div class="tp-row two">
                <select id="us-user" class="tp-input"><option value="">Todos os servidores</option></select>
                <button type="button" class="tp-btn primary" id="us-refresh"><i class="fa-solid fa-rotate"></i> Atualizar</button>
            </div>
            <div id="us-summary"></div>
            <div class="tp-sub">Últimos usos registrados</div>
            <div id="us-log"></div>
            <div class="tp-row"><button type="button" class="tp-btn" id="us-csv"><i class="fa-solid fa-file-csv"></i> Exportar histórico (CSV)</button></div>`;
        $('us-refresh').addEventListener('click', loadUsage);
        $('us-user').addEventListener('change', renderUsage);
        $('us-csv').addEventListener('click', () => {
            const rows = state.usageRows || [];
            if (!rows.length) { toast('Nenhum registro para exportar.', 'err'); return; }
            const q = c => `"${String(c ?? '').replace(/"/g, '""')}"`;
            const csv = '\ufeff' + ['Data/Hora;Servidor;Função;Detalhe'].concat(rows.map(r => [new Date(r.criado_em).toLocaleString('pt-BR'), r.email, r.funcao, r.detalhe].map(q).join(';'))).join('\r\n');
            download('historico_uso_servidores.csv', csv, 'text/csv;charset=utf-8');
        });
    }

    async function loadUsage() {
        const sum = $('us-summary');
        if (!sum) return;
        sum.innerHTML = '<div class="tp-hint"><i class="fa-solid fa-spinner fa-spin"></i> Carregando histórico...</div>';
        try {
            state.usageRows = await GeoAuth.fetchUsage(2000);
            const sel = $('us-user');
            const cur = sel.value;
            const emails = Array.from(new Set(state.usageRows.map(r => r.email))).sort();
            sel.innerHTML = '<option value="">Todos os servidores</option>' + emails.map(e => `<option value="${esc(e)}">${esc(e)}</option>`).join('');
            sel.value = emails.includes(cur) ? cur : '';
            renderUsage();
        } catch (e) {
            sum.innerHTML = `<div class="tp-hint">Não foi possível carregar o histórico: ${esc(e.message)}. Verifique se o SQL de "supabase_historico_uso.sql" foi executado no Supabase e se você entrou com o e-mail de administrador.</div>`;
            const lg = $('us-log'); if (lg) lg.innerHTML = '';
        }
    }

    function renderUsage() {
        const all = state.usageRows || [];
        const who = $('us-user').value;
        const rows = who ? all.filter(r => r.email === who) : all;
        const fmt = d => new Date(d).toLocaleString('pt-BR');
        const byUser = {};
        all.forEach(r => { const u = byUser[r.email] || (byUser[r.email] = { n: 0, last: r.criado_em }); u.n++; if (r.criado_em > u.last) u.last = r.criado_em; });
        const byFn = {};
        rows.forEach(r => { byFn[r.funcao] = (byFn[r.funcao] || 0) + 1; });
        const topFn = Object.entries(byFn).sort((a, b) => b[1] - a[1]).slice(0, 12);
        $('us-summary').innerHTML = `
            <div class="tp-sub" style="margin-top:6px;">Servidores (${Object.keys(byUser).length})</div>
            <div class="vx-table-wrap"><table class="vx-table"><thead><tr><th>Servidor</th><th>Usos</th><th>Último acesso</th></tr></thead><tbody>${
                Object.entries(byUser).sort((a, b) => b[1].n - a[1].n).map(([e, u]) => `<tr><td>${esc(e)}</td><td>${u.n}</td><td>${esc(fmt(u.last))}</td></tr>`).join('') || '<tr><td colspan="3">Sem registros.</td></tr>'
            }</tbody></table></div>
            <div class="tp-sub">Funções mais usadas${who ? ' por ' + esc(who) : ''}</div>
            <div class="vx-table-wrap"><table class="vx-table"><thead><tr><th>Função</th><th>Usos</th></tr></thead><tbody>${
                topFn.map(([f, n]) => `<tr><td>${esc(f)}</td><td>${n}</td></tr>`).join('') || '<tr><td colspan="2">Sem registros.</td></tr>'
            }</tbody></table></div>`;
        $('us-log').innerHTML = `<div class="vx-table-wrap"><table class="vx-table"><thead><tr><th>Data/Hora</th><th>Servidor</th><th>Função</th></tr></thead><tbody>${
            rows.slice(0, 200).map(r => `<tr><td>${esc(fmt(r.criado_em))}</td><td>${esc(r.email)}</td><td>${esc(r.funcao)}${r.detalhe ? ' <small>(' + esc(r.detalhe) + ')</small>' : ''}</td></tr>`).join('') || '<tr><td colspan="3">Sem registros.</td></tr>'
        }</tbody></table></div>${rows.length > 200 ? '<div class="tp-hint">Mostrando os 200 mais recentes. Exporte o CSV para ver todos.</div>' : ''}`;
    }

    /* Registro automático das funções utilizadas pelos servidores (clique em botões) */
    const USAGE_LABELS = {
        'adv-go': 'Busca Avançada: Buscar', 'co-go-lot': 'Coordenadas: Localizar lote', 'co-go': 'Coordenadas: Ir para coordenada',
        'co-pick-lot': 'Coordenadas: Selecionar no mapa (lote)', 'co-pick': 'Coordenadas: Selecionar no mapa (ponto)',
        'co-save-lot': 'Coordenadas: Salvar lote', 'co-save-pt': 'Coordenadas: Salvar ponto', 'co-copy-lot': 'Coordenadas: Copiar',
        'vx-gen': 'Desenho: Gerar coordenadas dos vértices', 'vx-copy': 'Desenho: Copiar coordenadas', 'vx-csv': 'Desenho: Coordenadas CSV', 'vx-txt': 'Desenho: Coordenadas TXT',
        'ex-geojson': 'Desenho: Exportar GeoJSON', 'ex-kml': 'Desenho: Exportar KML', 'ex-png': 'Desenho: Exportar PNG',
        'vl-all': 'Extrair Vértices: Camada inteira', 'vl-pick': 'Extrair Vértices: Selecionar feição', 'vl-copy': 'Extrair Vértices: Copiar', 'vl-csv': 'Extrair Vértices: CSV', 'vl-txt': 'Extrair Vértices: TXT',
        'pr-go': 'Imprimir Mapa: Imprimir / Salvar PDF', 'pr-dl-img': 'Imprimir Mapa: Baixar PNG',
        'btn-measure-dist': 'Medir Distância', 'btn-measure-area': 'Medir Área'
    };
    function setupUsageTracking() {
        document.addEventListener('click', e => {
            if (!window.GeoAuth || !GeoAuth.isStaff()) return;
            const t = e.target.closest && e.target.closest('button');
            if (!t) return;
            if (t.id && t.id.startsWith('dock-')) {
                const name = t.id.slice(5);
                if (name === 'historico') return;
                const lbl = t.querySelector('span') ? t.querySelector('span').textContent.trim() : t.title;
                if (PANELS[name]) { if (state.panel === name) GeoAuth.logUse('Abriu: ' + PANELS[name].label); }
                else GeoAuth.logUse(lbl);
            } else if (t.dataset && t.dataset.dmode) {
                GeoAuth.logUse('Desenhar: ' + (t.querySelector('span') ? t.querySelector('span').textContent.trim() : t.dataset.dmode));
            } else if (t.id && USAGE_LABELS[t.id]) {
                GeoAuth.logUse(USAGE_LABELS[t.id]);
            }
        });
    }

    function buildDock() {
        const wrap = document.querySelector('.main-wrapper');
        const dock = document.createElement('aside');
        dock.className = 'tools-dock collapsed';
        dock.id = 'tools-dock';

        const head = document.createElement('div');
        head.className = 'dock-header';
        head.innerHTML = `<span><i class="fa-solid fa-screwdriver-wrench"></i> Ferramentas</span>
            <button type="button" class="dock-collapse-btn" id="dock-collapse-btn" title="Recolher / Expandir barra de ferramentas">
                <i class="fa-solid fa-chevron-down"></i>
            </button>`;
        dock.appendChild(head);

        const list = document.createElement('div');
        list.className = 'dock-list';
        dock.appendChild(list);

        head.querySelector('#dock-collapse-btn').addEventListener('click', () => {
            const collapsed = dock.classList.toggle('collapsed');
            head.querySelector('#dock-collapse-btn i').className = `fa-solid fa-chevron-${collapsed ? 'down' : 'up'}`;
        });

        const btn = (id, icon, label, title, fn) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.id = id;
            b.className = 'dock-btn';
            b.title = title || label;
            b.innerHTML = `<i class="fa-solid ${icon}"></i><span>${esc(label)}</span>`;
            b.addEventListener('click', fn);
            list.appendChild(b);
            return b;
        };

        // 1. Painéis principais (Busca, Coordenadas, Desenho, Impressão)
        Object.entries(PANELS).forEach(([k, p]) => btn('dock-' + k, p.icon, p.label, p.title, () => {
            if (typeof stopMeasureMode === 'function') stopMeasureMode();
            togglePanel(k);
        }));

        list.appendChild(Object.assign(document.createElement('div'), { className: 'dock-sep' }));

        // 2. Ferramentas trazidas da barra superior (Medir Distância, Medir Área, GPS, Visão Inicial)
        btn('dock-measure-dist', 'fa-ruler', 'Medir Distância', 'Medir distância entre pontos no mapa', () => {
            closePanel();
            if (typeof toggleMeasureMode === 'function') toggleMeasureMode('distance');
        });
        btn('dock-measure-area', 'fa-draw-polygon', 'Medir Área', 'Medir área (m² / ha) e perímetro no mapa', () => {
            closePanel();
            if (typeof toggleMeasureMode === 'function') toggleMeasureMode('area');
        });
        btn('dock-locate', 'fa-crosshairs', 'Localização (GPS)', 'Encontrar minha localização atual (GPS)', () => {
            toast('Buscando sua localização GPS...', 'info', 2200);
            map.locate({ setView: true, maxZoom: 17 });
        });
        btn('dock-home', 'fa-house', 'Enquadrar Mapa', 'Voltar para o enquadramento inicial de Matinhos', () => {
            map.flyTo(INITIAL_CENTER, INITIAL_ZOOM, { duration: 1.0 });
        });

        list.appendChild(Object.assign(document.createElement('div'), { className: 'dock-sep' }));

        // 3. Visualização (Mini-mapa, Modo escuro, Tela cheia)
        btn('dock-minimap', 'fa-map', 'Mini-mapa', 'Mostrar / ocultar mini-mapa de localização', toggleMinimap);
        btn('dock-dark', 'fa-moon', 'Modo Escuro', 'Alternar entre modo claro e modo escuro', toggleDark);
        btn('dock-fullscreen', 'fa-expand', 'Tela Cheia', 'Entrar / sair da tela cheia', toggleFullscreen);

        L.DomEvent.disableClickPropagation(dock);
        L.DomEvent.disableScrollPropagation(dock);
        wrap.appendChild(dock);

        const pwrap = document.createElement('div');
        pwrap.id = 'tool-panels';
        L.DomEvent.disableClickPropagation(pwrap);
        L.DomEvent.disableScrollPropagation(pwrap);
        wrap.appendChild(pwrap);
    }

    function togglePanel(name) {
        if (state.panel === name) { closePanel(); return; }
        closePanel();
        const def = PANELS[name];
        let el = $('panel-' + name);
        if (!el) {
            el = document.createElement('div');
            el.id = 'panel-' + name;
            el.className = 'tool-panel';
            el.innerHTML = `<div class="tool-panel-head"><span><i class="fa-solid ${def.icon}"></i> ${def.title}</span>
                <button type="button" class="tool-panel-close" title="Fechar (Esc)"><i class="fa-solid fa-xmark"></i></button></div>
                <div class="tool-panel-body"></div>`;
            $('tool-panels').appendChild(el);
            el.querySelector('.tool-panel-close').addEventListener('click', closePanel);
            def.build(el.querySelector('.tool-panel-body'));
        }
        el.classList.add('open');
        const dockBtn = $('dock-' + name);
        if (dockBtn) dockBtn.classList.add('active');
        state.panel = name;
        if (def.onOpen) def.onOpen();
    }

    function closePanel() {
        if (!state.panel) return;
        const name = state.panel;
        const el = $('panel-' + name);
        if (el) el.classList.remove('open');
        const dockBtn = $('dock-' + name);
        if (dockBtn) dockBtn.classList.remove('active');
        if (PANELS[name].onClose) PANELS[name].onClose();
        state.panel = null;
    }

    /* ---------- BUSCA AVANÇADA ---------- */
    function buildSearchPanel(body) {
        body.innerHTML = `
            <div class="tp-row"><input type="text" id="adv-q" class="tp-input" placeholder="Rua, inscrição, loteamento, bairro, zona..." autocomplete="off"></div>
            <div class="tp-row two">
                <select id="adv-scope" class="tp-input">
                    <option value="all">Todos os campos</option>
                    <option value="Logradouro">Logradouro / Rua</option>
                    <option value="Loteamento">Loteamento</option>
                    <option value="Bairro">Bairro</option>
                    <option value="Layer">Zona / Bairro IPM</option>
                    <option value="nome">Nome (parques, praças...)</option>
                </select>
                <button type="button" class="tp-btn primary" id="adv-go"><i class="fa-solid fa-magnifying-glass"></i> Buscar</button>
            </div>
            <label class="tp-check"><input type="checkbox" id="adv-visible"> Somente camadas ligadas</label>
            <div id="adv-count" class="tp-hint">Digite ao menos 2 caracteres. Vários termos = todos devem aparecer.</div>
            <div id="adv-results" class="adv-results"></div>`;
        $('adv-go').addEventListener('click', runSearch);
        $('adv-q').addEventListener('keydown', e => { if (e.key === 'Enter') runSearch(); });
        $('adv-q').addEventListener('input', () => { clearTimeout(buildSearchPanel._t); buildSearchPanel._t = setTimeout(runSearch, 250); });
        $('adv-scope').addEventListener('change', runSearch);
        $('adv-visible').addEventListener('change', runSearch);
    }

    function searchFeatures(q, scope, onlyVisible) {
        const terms = norm(q).trim().split(/\s+/).filter(Boolean);
        const out = [];
        if (!terms.length) return out;
        const groupedStreets = new Map();
        eachFeatureLayer((l, id, restr) => {
            if (onlyVisible && !map.hasLayer(layersMap[id])) return;
            const p = l.feature.properties || {};
            let hay = '';
            if (scope === 'all') {
                hay = norm(Object.entries(p).filter(([k]) => !SKIP_PROPS.has(k)).map(([, v]) => v).join(' '));
            } else if (scope === 'Logradouro') {
                hay = norm([p.Logradouro, p.Nome, p.nome_logradouro, p['Logradouro - Nome']].filter(Boolean).join(' '));
            } else {
                hay = norm(p[scope]);
            }
            if (!hay || !terms.every(t => hay.includes(t))) return;

            // Agrupa múltiplos segmentos da mesma rua na mesma camada para evitar 30 resultados duplicados
            const isStreetFeat = !!(p.Logradouro || p.nome_logradouro || (l.layerDef && l.layerDef.type === 'line' && p.Nome));
            if (isStreetFeat) {
                const sName = String(p.Logradouro || p.nome_logradouro || p.Nome || '').trim();
                const key = id + '|' + norm(sName);
                const lb = l.getBounds ? l.getBounds() : (l.getLatLng ? L.latLngBounds([l.getLatLng(), l.getLatLng()]) : null);
                const prev = groupedStreets.get(key);
                if (prev) {
                    if (lb && prev.bounds) prev.bounds.extend(lb);
                    return;
                }
                const rec = { l, id, restr, isStreet: true, bounds: lb ? L.latLngBounds(lb.getSouthWest(), lb.getNorthEast()) : null };
                groupedStreets.set(key, rec);
                out.push(rec);
            } else {
                out.push({ l, id, restr });
            }
        });
        return out;
    }

    function runSearch() {
        const q = $('adv-q').value.trim();
        const res = $('adv-results');
        const count = $('adv-count');
        if (q.length < 2) { res.innerHTML = ''; count.textContent = 'Digite ao menos 2 caracteres. Vários termos = todos devem aparecer.'; return; }
        const found = searchFeatures(q, $('adv-scope').value, $('adv-visible').checked);
        const LIMIT = 60;
        count.textContent = found.length ? `${found.length} resultado(s)${found.length > LIMIT ? ` — mostrando os ${LIMIT} primeiros` : ''}` : 'Nenhum resultado encontrado.';
        res.innerHTML = '';
        found.slice(0, LIMIT).forEach(rec => {
            const { l, id, restr } = rec;
            const p = l.feature.properties || {};
            const d = document.createElement('div');
            d.className = 'adv-item';
            const sub = [layerTitle(l, id), p.Bairro].filter(Boolean).join(' · ');
            d.innerHTML = `<b>${esc(featureName(p, l.layerDef))}</b><span>${restr ? '<i class="fa-solid fa-lock"></i> ' : ''}${esc(sub)}</span>`;
            d.addEventListener('click', () => goToFeature(l, id, rec.bounds, rec.isStreet));
            res.appendChild(d);
        });
    }

    function goToFeature(l, id, customBounds, isStreet) {
        const g = layersMap[id];
        if (g && !map.hasLayer(g)) {
            const cb = $('layer-' + id);
            if (cb && !cb.checked) {
                cb.checked = true;
                cb.dispatchEvent(new Event('change'));
            } else {
                g.addTo(map);
            }
        }
        if (isStreet && window.viarioLabelsEnabledMap && window.viarioIndexMap && window.viarioIndexMap[id] && !window.viarioLabelsEnabledMap[id]) {
            window.viarioLabelsEnabledMap[id] = true;
            if (window.syncViarioLabelButtons) window.syncViarioLabelButtons();
            if (window.updateViarioLabels) window.updateViarioLabels();
        }
        const b = (customBounds && customBounds.isValid())
            ? customBounds
            : (l.getBounds ? l.getBounds() : L.latLngBounds([l.getLatLng(), l.getLatLng()]));
        const def = l.layerDef || state.restrictedDefsById.get(id);
        const sw = b.getSouthWest(), ne = b.getNorthEast();
        if (sw.equals(ne)) {
            map.setView(sw, Math.max(map.getZoom(), (def && def.min_zoom) ? def.min_zoom : 17));
        } else {
            map.fitBounds(b, { padding: [60, 60], maxZoom: 18 });
        }
        const prev = window.GEO_TOOL_BUSY; window.GEO_TOOL_BUSY = false;
        if (l.fire) l.fire('click', { latlng: b.getCenter() });
        window.GEO_TOOL_BUSY = prev;
    }

    /* ---------- COORDENADAS E LOCALIZADOR DE LOTE (MULTI-VÉRTICES & COMPARAÇÃO) ---------- */
    const SAVED_LOT_COLORS = ['#10b981', '#f59e0b', '#8b5cf6', '#f43f5e', '#14b8a6', '#f97316', '#6366f1', '#84cc16'];

    function ensureCoordLotGroup() {
        if (!state.savedCoordLotsGroup) state.savedCoordLotsGroup = new L.FeatureGroup().addTo(map);
        if (!state.coordLotGroup) state.coordLotGroup = new L.FeatureGroup().addTo(map);
        if (!state.coordTempGroup) state.coordTempGroup = new L.FeatureGroup().addTo(map);
    }

    function updateCoordPlaceholders() {
        const isUtm = $('co-mode') ? $('co-mode').value === 'utm' : true;
        if ($('co-a')) $('co-a').placeholder = isUtm ? 'Este (E)  ex.: 752453,75' : 'Latitude  ex.: -25,8175';
        if ($('co-b')) $('co-b').placeholder = isUtm ? 'Norte (N)  ex.: 7153896,31' : 'Longitude  ex.: -48,536';
        const n = state.coordVertexCount || 4;
        for (let i = 1; i <= n; i++) {
            const ea = $(`co-v${i}-a`), eb = $(`co-v${i}-b`);
            if (ea) ea.placeholder = isUtm ? (i === 1 ? `Este (E) V1 ex: 752400` : `Este (E) V${i}`) : (i === 1 ? `Latitude V1 ex: -25.8175` : `Latitude V${i}`);
            if (eb) eb.placeholder = isUtm ? (i === 1 ? `Norte (N) V1 ex: 7153800` : `Norte (N) V${i}`) : (i === 1 ? `Longitude V1 ex: -48.536` : `Longitude V${i}`);
        }
        const nextLbl = $('co-next-vlabel');
        if (nextLbl) nextLbl.textContent = `V${n + 1}`;
        const btnLot = $('co-pick-lot');
        if (btnLot && state.coordPickMode !== 'lot') {
            btnLot.innerHTML = `<i class="fa-solid fa-crosshairs"></i> Capturar ${n} vértices por clique`;
        }
    }

    function readCurrentVertexInputs() {
        const vals = [];
        const n = state.coordVertexCount || 4;
        for (let i = 1; i <= n; i++) {
            const ea = $(`co-v${i}-a`), eb = $(`co-v${i}-b`);
            vals.push({
                a: ea ? ea.value : '',
                b: eb ? eb.value : ''
            });
        }
        return vals;
    }

    function renderVertexRows(preservedValues) {
        const container = $('co-vertices-list');
        if (!container) return;
        const vals = preservedValues || readCurrentVertexInputs();
        const n = state.coordVertexCount || 4;
        let html = '';
        for (let i = 1; i <= n; i++) {
            const vA = vals[i - 1] ? vals[i - 1].a : '';
            const vB = vals[i - 1] ? vals[i - 1].b : '';
            const tagClass = `v${((i - 1) % 4) + 1}`;
            const delBtn = i > 4
                ? `<button type="button" class="co-del-vbtn" data-del-v="${i}" title="Remover Vértice V${i}"><i class="fa-solid fa-xmark"></i></button>`
                : '';
            html += `
                <div class="co-vrow" data-v="${i}">
                    <span class="co-vtag ${tagClass}" title="Vértice ${i}">V${i}</span>
                    <input type="text" id="co-v${i}-a" class="tp-input co-coord-input" value="${esc(vA)}">
                    <input type="text" id="co-v${i}-b" class="tp-input co-coord-input" value="${esc(vB)}">
                    ${delBtn}
                </div>`;
        }
        container.innerHTML = html;

        container.querySelectorAll('.co-coord-input').forEach(inp => {
            inp.addEventListener('keydown', e => {
                if (e.key === 'Enter') locateLot();
            });
        });

        container.querySelectorAll('.co-del-vbtn').forEach(btn => {
            btn.addEventListener('click', () => {
                const idx = parseInt(btn.getAttribute('data-del-v'), 10);
                removeVertexRow(idx);
            });
        });

        updateCoordPlaceholders();
    }

    function addVertexRow() {
        const vals = readCurrentVertexInputs();
        state.coordVertexCount = (state.coordVertexCount || 4) + 1;
        vals.push({ a: '', b: '' });
        renderVertexRows(vals);
        const newInput = $(`co-v${state.coordVertexCount}-a`);
        if (newInput) newInput.focus();
        toast(`Vértice V${state.coordVertexCount} adicionado!`, 'info', 1400);
    }

    function removeVertexRow(idx) {
        if ((state.coordVertexCount || 4) <= 4) return;
        const vals = readCurrentVertexInputs();
        vals.splice(idx - 1, 1);
        state.coordVertexCount = Math.max(4, vals.length);
        renderVertexRows(vals);
        toast(`Vértice V${idx} removido. Total: ${state.coordVertexCount} vértices.`, 'info', 1400);
    }

    function setVertexRowCount(count, valuesArray) {
        state.coordVertexCount = Math.max(4, count);
        renderVertexRows(valuesArray || []);
    }

    function parsePastedCoords(raw) {
        if (!raw || !raw.trim()) return null;
        let text = raw.replace(/[vV]\d+[:\s]*/g, ' ')
                      .replace(/[pP]\d+[:\s]*/g, ' ')
                      .replace(/[eE][:\s=]+/g, ' ')
                      .replace(/[nN][:\s=]+/g, ' ')
                      .replace(/[xX][:\s=]+/g, ' ')
                      .replace(/[yY][:\s=]+/g, ' ')
                      .replace(/[lL]at(itude)?[:\s=]+/gi, ' ')
                      .replace(/[lL]on(gitude)?[:\s=]+/gi, ' ');
        text = text.replace(/(\d+),(\d+)/g, '$1.$2');
        const matches = text.match(/-?\d+(?:\.\d+)?/g);
        if (!matches || matches.length < 6) return null;
        const nums = matches.map(Number);
        const pairCount = Math.floor(nums.length / 2);
        const pairs = [];
        for (let i = 0; i < pairCount; i++) {
            pairs.push({ a: nums[i * 2], b: nums[i * 2 + 1] });
        }
        if (pairs.length > 4) {
            const first = pairs[0], last = pairs[pairs.length - 1];
            if (Math.abs(first.a - last.a) < 1e-6 && Math.abs(first.b - last.b) < 1e-6) {
                pairs.pop();
            }
        }
        return pairs;
    }

    function identifyLotCadastre(center) {
        const matches = [];
        const seen = new Set();
        if (typeof layersMap !== 'undefined' && layersMap) {
            const priorityIds = [
                'loteamento_por_bairro',
                'zoneamento_corrigido',
                'limite_bairros_ipm',
                'restrito_areas_publicas',
                'restrito_areas_privadas',
                'restrito_ocupacoes'
            ];
            const allIds = [...priorityIds, ...Object.keys(layersMap).filter(k => !priorityIds.includes(k))];
            allIds.forEach(id => {
                const group = layersMap[id];
                if (!group || !group.eachLayer) return;
                group.eachLayer(l => {
                    if (l.feature && l.feature.geometry) {
                        const gt = l.feature.geometry.type;
                        if (gt !== 'Polygon' && gt !== 'MultiPolygon') return;
                        if (pointInGeom(center.lat, center.lng, l.feature.geometry)) {
                            const p = l.feature.properties || {};
                            const n = featureName(p, l.layerDef);
                            const title = layerTitle(l, id);
                            const key = `${title}|${n}`;
                            if (!seen.has(key)) {
                                seen.add(key);
                                matches.push({ id, title, name: n, p, layer: l });
                            }
                        }
                    }
                });
            });
        }
        return matches;
    }

    function buildCoordsPanel(body) {
        state.coordVertexCount = state.coordVertexCount || 4;
        body.innerHTML = `
            <div class="tp-sub" style="margin-top:0;">Localizar por Coordenadas</div>
            <div class="co-tabs">
                <button type="button" class="co-tab active" data-tab="lot" id="tab-co-lot"><i class="fa-solid fa-draw-polygon"></i> Vértices (Lote)</button>
                <button type="button" class="co-tab" data-tab="single" id="tab-co-single"><i class="fa-solid fa-location-dot"></i> Par Único (Lote)</button>
            </div>

            <div class="tp-row" style="margin-top:6px;margin-bottom:6px;">
                <select id="co-mode" class="tp-input">
                    <option value="utm" selected>UTM 22S SIRGAS 2000 (Este E, Norte N)</option>
                    <option value="dd">Graus decimais (Latitude, Longitude)</option>
                </select>
            </div>

            <!-- MODO VÉRTICES / LOTE -->
            <div id="co-lot-box">
                <div class="tp-row" style="margin-bottom:6px;">
                    <input type="text" id="co-lot-name" class="tp-input" placeholder="Identificação (opcional) — ex.: Matrícula 12.345 / Lote 02">
                </div>
                <div style="display:flex; justify-content:space-between; align-items:center; margin:4px 0 6px;">
                    <span class="tp-hint" style="margin:0;">Vértices do lote (em ordem do perímetro):</span>
                    <button type="button" class="co-paste-btn" id="co-toggle-paste" title="Colar memorial descritivo ou lista de coordenadas">
                        <i class="fa-regular fa-paste"></i> Colar lista / Memorial
                    </button>
                </div>

                <div id="co-paste-panel" class="co-paste-wrap" style="display:none;">
                    <textarea id="co-paste-text" class="co-paste-area" placeholder="Cole aqui as coordenadas do memorial descritivo, Word ou Excel (4 ou mais pares de coordenadas E/N ou Lat/Lon)..."></textarea>
                    <div class="tp-row two" style="margin-top:6px; margin-bottom:0;">
                        <button type="button" class="tp-btn primary" id="co-paste-apply"><i class="fa-solid fa-check"></i> Processar Texto</button>
                        <button type="button" class="tp-btn" id="co-paste-cancel">Fechar</button>
                    </div>
                </div>

                <div id="co-vertices-list"></div>

                <div class="co-add-vrow">
                    <button type="button" class="co-add-vbtn" id="co-add-vertex" title="Adicionar mais um vértice conforme necessidade técnica de análise">
                        <span class="co-plus-badge"><i class="fa-solid fa-plus"></i></span> Adicionar Vértice (<span id="co-next-vlabel">V5</span>)
                    </button>
                </div>

                <div class="tp-row two" style="margin-top:8px;">
                    <button type="button" class="tp-btn primary" id="co-go-lot"><i class="fa-solid fa-map-location-dot"></i> Localizar Lote</button>
                    <button type="button" class="tp-btn" id="co-clear-inputs"><i class="fa-solid fa-eraser"></i> Limpar</button>
                </div>

                <div class="tp-row" style="margin-top:6px;">
                    <button type="button" class="tp-btn ${state.showLotDims ? 'active' : ''}" id="co-toggle-dims" title="Ativar ou ocultar as medidas lineares nos lados do polígono desenhado na tela">
                        <i class="fa-solid ${state.showLotDims ? 'fa-eye-slash' : 'fa-ruler-combined'}"></i>
                        <span>${state.showLotDims ? 'Ocultar Medidas Lineares na Tela' : 'Mostrar Medidas Lineares na Tela'}</span>
                    </button>
                </div>

                <div class="tp-sub">Capturar no mapa</div>
                <div class="tp-row">
                    <button type="button" class="tp-btn" id="co-pick-lot"><i class="fa-solid fa-crosshairs"></i> Capturar 4 vértices por clique</button>
                </div>
            </div>

            <!-- MODO PONTO ÚNICO / PAR ÚNICO -->
            <div id="co-single-box" style="display:none;">
                <div class="tp-hint" style="margin:2px 0 6px;">Informe ou cole um único par de coordenadas (E, N ou Lat, Lon) para localizar o lote/ponto no mapa:</div>
                <div class="tp-row two">
                    <input type="text" id="co-a" class="tp-input" placeholder="Este (E)  ex.: 752453,75">
                    <input type="text" id="co-b" class="tp-input" placeholder="Norte (N)  ex.: 7153896,31">
                </div>
                <div class="tp-row two">
                    <button type="button" class="tp-btn primary" id="co-go"><i class="fa-solid fa-location-arrow"></i> Localizar no Mapa</button>
                    <button type="button" class="tp-btn" id="co-single-clear"><i class="fa-solid fa-eraser"></i> Limpar</button>
                </div>
                <div class="tp-sub">Capturar coordenada no mapa</div>
                <div class="tp-row">
                    <button type="button" class="tp-btn" id="co-pick"><i class="fa-solid fa-crosshairs"></i> Ativar captura por clique</button>
                </div>
            </div>

            <div id="co-out" class="co-out">Nenhum lote ou coordenada localizado.</div>
            <div id="co-saved-section"></div>`;

        renderVertexRows();
        renderSavedCoordLots();

        const setTab = tab => {
            state.coordTab = tab;
            $('tab-co-lot').classList.toggle('active', tab === 'lot');
            $('tab-co-single').classList.toggle('active', tab === 'single');
            $('co-lot-box').style.display = tab === 'lot' ? 'block' : 'none';
            $('co-single-box').style.display = tab === 'single' ? 'block' : 'none';
            stopPick();
        };

        $('tab-co-lot').addEventListener('click', () => setTab('lot'));
        $('tab-co-single').addEventListener('click', () => setTab('single'));
        $('co-mode').addEventListener('change', updateCoordPlaceholders);
        $('co-add-vertex').addEventListener('click', addVertexRow);

        // Painel colar memorial
        $('co-toggle-paste').addEventListener('click', () => {
            const p = $('co-paste-panel');
            p.style.display = p.style.display === 'none' ? 'block' : 'none';
            if (p.style.display === 'block') $('co-paste-text').focus();
        });
        $('co-paste-cancel').addEventListener('click', () => { $('co-paste-panel').style.display = 'none'; });
        $('co-paste-apply').addEventListener('click', () => {
            const raw = $('co-paste-text').value;
            const parsed = parsePastedCoords(raw);
            if (!parsed || parsed.length < 3) {
                toast('Não foi possível identificar pares suficientes de coordenadas no texto colado. Verifique os valores.', 'err', 4000);
                return;
            }
            const isUtm = Math.abs(parsed[0].a) > 90 || Math.abs(parsed[0].b) > 90;
            $('co-mode').value = isUtm ? 'utm' : 'dd';
            const formattedVals = parsed.map(pt => ({ a: String(pt.a), b: String(pt.b) }));
            setVertexRowCount(Math.max(4, parsed.length), formattedVals);
            $('co-paste-panel').style.display = 'none';
            $('co-paste-text').value = '';
            toast(`${parsed.length} vértices preenchidos com sucesso!`, 'ok', 2000);
            locateLot();
        });

        $('co-clear-inputs').addEventListener('click', () => {
            const n = state.coordVertexCount || 4;
            for (let i = 1; i <= n; i++) {
                if ($(`co-v${i}-a`)) $(`co-v${i}-a`).value = '';
                if ($(`co-v${i}-b`)) $(`co-v${i}-b`).value = '';
            }
            if ($('co-lot-name')) $('co-lot-name').value = '';
            clearCoordLot();
        });

        $('co-go-lot').addEventListener('click', locateLot);
        $('co-toggle-dims').addEventListener('click', toggleLotDimensions);
        $('co-pick-lot').addEventListener('click', () => togglePick('lot'));
        $('co-go').addEventListener('click', goToCoord);
        if ($('co-single-clear')) {
            $('co-single-clear').addEventListener('click', () => {
                $('co-a').value = '';
                $('co-b').value = '';
                clearCoordLot();
            });
        }
        $('co-a').addEventListener('paste', e => {
            const pasted = (e.clipboardData || window.clipboardData).getData('text');
            const pair = parseSinglePairText(pasted);
            if (pair) {
                e.preventDefault();
                $('co-a').value = pair.a;
                $('co-b').value = pair.b;
                const isUtm = Math.abs(num(pair.a)) > 90 || Math.abs(num(pair.b)) > 90;
                if ($('co-mode')) $('co-mode').value = isUtm ? 'utm' : 'dd';
                updateCoordPlaceholders();
                goToCoord();
            }
        });
        ['co-a', 'co-b'].forEach(i => $(i).addEventListener('keydown', e => { if (e.key === 'Enter') goToCoord(); }));
        $('co-pick').addEventListener('click', () => togglePick('single'));

        syncLotDimsUI();
        updateCoordPlaceholders();
    }

    function syncLotDimsUI() {
        document.body.classList.toggle('show-lot-dims', !!state.showLotDims);
        const btnMain = $('co-toggle-dims');
        if (btnMain) {
            btnMain.classList.toggle('active', !!state.showLotDims);
            btnMain.innerHTML = `<i class="fa-solid ${state.showLotDims ? 'fa-eye-slash' : 'fa-ruler-combined'}"></i> <span>${state.showLotDims ? 'Ocultar Medidas Lineares na Tela' : 'Mostrar Medidas Lineares na Tela'}</span>`;
        }
        const btnCard = $('co-card-toggle-dims');
        if (btnCard) {
            btnCard.classList.toggle('active', !!state.showLotDims);
            btnCard.innerHTML = `<i class="fa-solid ${state.showLotDims ? 'fa-eye-slash' : 'fa-ruler-combined'}"></i> ${state.showLotDims ? 'Ocultar Medidas na Tela' : 'Mostrar Medidas na Tela'}`;
        }
    }

    function toggleLotDimensions() {
        state.showLotDims = !state.showLotDims;
        syncLotDimsUI();
        toast(
            state.showLotDims
                ? 'Medidas lineares exibidas no polígono do lote.'
                : 'Medidas lineares ocultadas no polígono do lote.',
            'info',
            2200
        );
    }

    const num = s => {
        let str = String(s || '').trim().replace(/\s+/g, '');
        if (!str) return NaN;
        if (str.includes('.') && str.includes(',')) {
            str = str.replace(/\./g, '').replace(',', '.');
        } else if (str.includes(',')) {
            str = str.replace(',', '.');
        } else if ((str.match(/\./g) || []).length > 1) {
            const last = str.lastIndexOf('.');
            str = str.slice(0, last).replace(/\./g, '') + str.slice(last);
        }
        return parseFloat(str);
    };

    function parseSinglePairText(raw) {
        if (!raw) return null;
        let text = String(raw).trim()
            .replace(/[eEnNxXyY][:\s=]+/g, ' ')
            .replace(/[lL]at(itude)?[:\s=]+/gi, ' ')
            .replace(/[lL]on(gitude)?[:\s=]+/gi, ' ');
        // Normaliza separadores de milhar brasileiros se houver vírgula decimal
        text = text.replace(/(\d)\.(\d{3})(?=[.,\s;]|$)/g, '$1$2');
        text = text.replace(/(\d)\.(\d{3})(?=[.,\s;]|$)/g, '$1$2');
        text = text.replace(/(\d),(\d+)/g, '$1.$2');
        const matches = text.match(/-?\d+(?:\.\d+)?/g);
        if (!matches || matches.length < 2) return null;
        return { a: matches[0], b: matches[1] };
    }

    function parseCoordPairToPoint(rawA, rawB, isUtm, vIdx) {
        const a = num(rawA), b = num(rawB);
        if (!isFinite(a) || !isFinite(b)) return { error: `Informe as coordenadas numéricas do Vértice V${vIdx}.` };
        if (isUtm) {
            if (a < 100000 || a > 900000 || b < 6000000 || b > 8000000) {
                return { error: `Vértice V${vIdx}: Coordenadas UTM fora da faixa de Matinhos (E 100000–900000, N 6000000–8000000).` };
            }
            const ll = fromUTM22S(a, b);
            return { v: vIdx, e: a, n: b, lat: ll.lat, lng: ll.lng, ll: L.latLng(ll.lat, ll.lng) };
        }
        if (Math.abs(a) > 90 || Math.abs(b) > 180) {
            return { error: `Vértice V${vIdx}: Latitude (-90 a 90) ou Longitude (-180 a 180) inválida.` };
        }
        const u = toUTM22S(a, b);
        return { v: vIdx, e: parseFloat(u.x), n: parseFloat(u.y), lat: a, lng: b, ll: L.latLng(a, b) };
    }

    function locateLot() {
        const coords = [];
        const isUtm = $('co-mode').value === 'utm';
        const totalRows = state.coordVertexCount || 4;

        // Verifica quantos vértices foram preenchidos
        const filledRows = [];
        for (let i = 1; i <= totalRows; i++) {
            const ea = $(`co-v${i}-a`), eb = $(`co-v${i}-b`);
            if (!ea || !eb) continue;
            const rawA = ea.value.trim(), rawB = eb.value.trim();
            if (rawA !== '' || rawB !== '') {
                filledRows.push({ i, ea, eb, rawA, rawB });
            }
        }

        if (!filledRows.length) {
            toast('Informe ao menos 1 par de coordenadas para localizar.', 'err');
            if ($(`co-v1-a`)) $(`co-v1-a`).focus();
            return;
        }

        // Busca direta por 1 único par de coordenadas (ex.: apenas V1 preenchido)
        if (filledRows.length === 1) {
            const row = filledRows[0];
            if (row.rawA === '' || row.rawB === '') {
                toast(`Informe os dois valores (E/N ou Lat/Lon) do Vértice V${row.i}.`, 'err');
                (row.rawA === '' ? row.ea : row.eb).focus();
                return;
            }
            const parsed = parseCoordPairToPoint(row.rawA, row.rawB, isUtm, row.i);
            if (parsed.error) {
                toast(parsed.error, 'err');
                row.ea.focus();
                return;
            }
            showCoordInfo(parsed.ll, true);
            toast('Localizado pelo par de coordenadas!', 'ok', 2200);
            return;
        }

        for (let i = 1; i <= totalRows; i++) {
            const ea = $(`co-v${i}-a`), eb = $(`co-v${i}-b`);
            if (!ea || !eb) continue;
            const rawA = ea.value.trim(), rawB = eb.value.trim();

            if (i > 4 && rawA === '' && rawB === '' && coords.length >= 3) {
                let anyLaterFilled = false;
                for (let j = i + 1; j <= totalRows; j++) {
                    const ja = $(`co-v${j}-a`), jb = $(`co-v${j}-b`);
                    if ((ja && ja.value.trim() !== '') || (jb && jb.value.trim() !== '')) {
                        anyLaterFilled = true;
                        break;
                    }
                }
                if (!anyLaterFilled) {
                    toast(`Informe as coordenadas do Vértice V${i} ou remova-o no botão (×).`, 'err');
                    ea.focus();
                    return;
                }
            }

            const parsed = parseCoordPairToPoint(rawA, rawB, isUtm, i);
            if (parsed.error) {
                toast(parsed.error, 'err');
                ea.focus();
                return;
            }
            coords.push(parsed);
        }

        if (coords.length < 3) {
            toast('Informe ao menos 3 vértices para delimitar o polígono/lote.', 'err');
            return;
        }

        const nVerts = coords.length;
        ensureCoordLotGroup();
        state.coordLotGroup.clearLayers();
        if (state.coordMarker) { state.coordMarker.remove(); state.coordMarker = null; }
        if (state.coordTempGroup) state.coordTempGroup.clearLayers();

        const pts = coords.map(c => c.ll);
        const poly = L.polygon(pts, {
            color: '#0284c7',
            weight: 3.5,
            fillColor: '#38bdf8',
            fillOpacity: 0.28
        }).addTo(state.coordLotGroup);

        // Distâncias dos N lados
        const sides = [];
        let perimeter = 0;
        for (let i = 0; i < nVerts; i++) {
            const next = (i + 1) % nVerts;
            const d = coords[i].ll.distanceTo(coords[next].ll);
            sides.push({ from: coords[i].v, to: coords[next].v, d });
            perimeter += d;

            const midLat = (coords[i].lat + coords[next].lat) / 2;
            const midLng = (coords[i].lng + coords[next].lng) / 2;
            const dimIcon = L.divIcon({
                className: 'lot-dim-wrap',
                html: `<span class="lot-dim-label">${fmtDist(d)}</span>`,
                iconSize: [0, 0]
            });
            L.marker([midLat, midLng], { icon: dimIcon, interactive: false, zIndexOffset: 2000 }).addTo(state.coordLotGroup);
        }

        // Área plana pelo Shoelace em UTM (área exata de memorial descritivo)
        let areaShoelace = 0;
        for (let i = 0; i < nVerts; i++) {
            const next = (i + 1) % nVerts;
            areaShoelace += (coords[i].e * coords[next].n) - (coords[next].e * coords[i].n);
        }
        const area = Math.abs(areaShoelace) / 2.0;

        // Vértices V1..Vn com pinos visíveis no mapa
        coords.forEach(c => {
            const pinIcon = L.divIcon({
                className: 'lot-vertex-pin-wrap',
                html: `<div class="lot-vertex-pin" title="Vértice V${c.v}"><span>V${c.v}</span></div>`,
                iconSize: [26, 26],
                iconAnchor: [13, 13]
            });
            const dd = `${c.lat.toFixed(6)}, ${c.lng.toFixed(6)}`;
            const utmStr = `E ${c.e.toFixed(2)} · N ${c.n.toFixed(2)}`;
            const m = L.marker(c.ll, { icon: pinIcon, zIndexOffset: 2500 }).addTo(state.coordLotGroup);
            m.bindTooltip(`<b>Vértice V${c.v}</b><br>UTM 22S: ${utmStr}<br>Lat/Lon: ${dd}<br><small>Clique para copiar</small>`, { direction: 'top', offset: [0, -14] });
            m.on('click', () => copyText(`${c.e.toFixed(2)}, ${c.n.toFixed(2)}`));
        });

        // Enquadrar o lote no mapa (incluindo matrículas salvas próximas para comparação imediata)
        const lotBounds = poly.getBounds();
        const fitB = L.latLngBounds(lotBounds.getSouthWest(), lotBounds.getNorthEast());
        const center = lotBounds.getCenter();
        (state.savedCoordLots || []).forEach(it => {
            if (it.visible && it.bounds && it.bounds.isValid && it.bounds.isValid()) {
                if (center.distanceTo(it.bounds.getCenter()) <= 5000) {
                    fitB.extend(it.bounds);
                }
            }
        });
        map.fitBounds(fitB, { padding: [60, 60], maxZoom: 19 });

        const customName = ($('co-lot-name') && $('co-lot-name').value.trim()) || '';
        const centLat = coords.reduce((s, c) => s + c.lat, 0) / nVerts;
        const centLng = coords.reduce((s, c) => s + c.lng, 0) / nVerts;
        if (customName) {
            const titleIcon = L.divIcon({
                className: 'lot-title-wrap',
                html: `<span class="lot-title-pill" style="border-color:#0284c7;color:#0369a1;">${esc(customName)}</span>`,
                iconSize: [0, 0]
            });
            L.marker([centLat, centLng], { icon: titleIcon, interactive: false, zIndexOffset: 2100 }).addTo(state.coordLotGroup);
        }

        // Identificação cadastral de loteamentos/zoneamento no centro do lote
        const cadMatches = identifyLotCadastre(center);
        let cadHtml = '';
        if (cadMatches.length) {
            const parts = cadMatches.map(m => `<b>${esc(m.title)}:</b> ${esc(m.name)}`);
            cadHtml = `<div class="co-cad-info"><i class="fa-solid fa-circle-info"></i> ${parts.join(' · ')}</div>`;
        }

        state.lastLocatedLot = {
            customName,
            coords: coords.map(c => ({ ...c })),
            pts: pts.slice(),
            area,
            perimeter,
            sides: sides.map(s => ({ ...s })),
            cadHtml,
            bounds: lotBounds,
            centroid: L.latLng(centLat, centLng)
        };

        // Tabela de verificação das N coordenadas
        const out = $('co-out');
        if (out) {
            const headTitle = customName ? `${esc(customName)} (${nVerts} Vértices)` : `Lote Localizado (${nVerts} Vértices)`;
            out.innerHTML = `
                <div class="co-lot-card">
                    <div class="co-lot-head">
                        <i class="fa-solid fa-draw-polygon"></i> <b>${headTitle}</b>
                    </div>
                    <div class="co-lot-metrics">
                        <div><span>Área:</span> <b>${fmtArea(area)}</b></div>
                        <div><span>Perímetro:</span> <b>${fmtDist(perimeter)}</b></div>
                    </div>
                    ${cadHtml}
                    <div class="co-table-wrap">
                        <table class="co-table">
                            <thead>
                                <tr>
                                    <th>V</th>
                                    <th>Este (E) / Lat</th>
                                    <th>Norte (N) / Lon</th>
                                    <th>Confrontação</th>
                                </tr>
                            </thead>
                            <tbody>
                                ${coords.map((c, i) => `<tr>
                                    <td><b style="color:#0284c7;">V${c.v}</b></td>
                                    <td>${c.e.toFixed(2)}<br><small style="color:#64748b;">${c.lat.toFixed(6)}</small></td>
                                    <td>${c.n.toFixed(2)}<br><small style="color:#64748b;">${c.lng.toFixed(6)}</small></td>
                                    <td>V${c.v}–V${sides[i].to}: <b>${fmtDist(sides[i].d)}</b></td>
                                </tr>`).join('')}
                            </tbody>
                        </table>
                    </div>
                    <div class="tp-row two" style="margin-top:8px; margin-bottom:6px;">
                        <button type="button" class="tp-btn ${state.showLotDims ? 'active' : ''}" id="co-card-toggle-dims" title="Ativar ou ocultar as medidas lineares no polígono desenhado na tela">
                            <i class="fa-solid ${state.showLotDims ? 'fa-eye-slash' : 'fa-ruler-combined'}"></i> ${state.showLotDims ? 'Ocultar Medidas' : 'Mostrar Medidas'}
                        </button>
                        <button type="button" class="tp-btn" id="co-open-print" style="background:#0f766e;color:#fff;border-color:#0f766e;" title="Abrir o Croqui de Impressão / PDF enquadrando os lotes">
                            <i class="fa-solid fa-print"></i> Gerar Croqui
                        </button>
                    </div>
                    <div class="tp-row three" style="margin-top:0; margin-bottom:0;">
                        <button type="button" class="tp-btn" id="co-copy-lot" title="Copiar memorial/tabela de vértices"><i class="fa-regular fa-copy"></i> Copiar</button>
                        <button type="button" class="tp-btn primary" id="co-save-lot" title="Salvar esta matrícula/lote no mapa para adicionar outra e comparar no croqui"><i class="fa-solid fa-floppy-disk"></i> Salvar Lote</button>
                        <button type="button" class="tp-btn danger" id="co-clear-lot" title="Limpar visualização atual"><i class="fa-solid fa-trash-can"></i> Limpar</button>
                    </div>
                </div>`;

            $('co-card-toggle-dims').addEventListener('click', toggleLotDimensions);
            $('co-open-print').addEventListener('click', openCroquiForLots);
            $('co-copy-lot').addEventListener('click', () => {
                const header = ['Vertice', 'UTM_E_22S', 'UTM_N_22S', 'Latitude', 'Longitude', 'Lado_Comprimento'];
                const lines = coords.map((c, i) => [`V${c.v}`, c.e.toFixed(2), c.n.toFixed(2), c.lat.toFixed(6), c.lng.toFixed(6), `${fmtDist(sides[i].d)}`]);
                const text = `${customName || 'LOTE LOCALIZADO'} (${nVerts} VÉRTICES) - GEOPORTAL DE MATINHOS\nÁrea: ${fmtArea(area)} | Perímetro: ${fmtDist(perimeter)}\n\n` + [header.join('\t')].concat(lines.map(x => x.join('\t'))).join('\n');
                copyText(text);
            });

            $('co-save-lot').addEventListener('click', saveCurrentCoordLot);
            $('co-clear-lot').addEventListener('click', clearCoordLot);
        }

        renderSavedCoordLots();
        if (state.printPreview) refreshPrintFrameContent();
        toast(`Lote localizado com sucesso! ${nVerts} vértices destacados no mapa.`, 'ok', 2600);
    }

    function openCroquiForLots() {
        const names = [];
        (state.savedCoordLots || []).forEach(it => { if (it.visible && it.name) names.push(it.name); });
        if (state.lastLocatedLot) names.push(state.lastLocatedLot.customName || 'Lote Localizado');
        else if (state.lastLocatedPoint) names.push('Ponto Localizado');

        fitAllCroquiFeatures(false);
        if (state.panel !== 'print') togglePanel('print');
        if (names.length && $('pr-sub') && !$('pr-sub').value.trim()) {
            $('pr-sub').value = names.join(' · ');
        }
        fitAllCroquiFeatures(false);
        refreshPrintFrameContent();
    }

    function saveCurrentCoordLot() {
        if (!state.lastLocatedLot) {
            toast('Localize um lote primeiro antes de salvar.', 'err');
            return;
        }
        ensureCoordLotGroup();
        const data = state.lastLocatedLot;
        const seq = state.savedCoordSeq++;
        const color = SAVED_LOT_COLORS[(seq - 1) % SAVED_LOT_COLORS.length];
        const nVerts = data.coords.length;
        const typedNow = ($('co-lot-name') && $('co-lot-name').value.trim()) || '';
        const lotName = typedNow || data.customName || `Matrícula / Lote #${seq} (${nVerts}V)`;

        const itemGroup = new L.FeatureGroup().addTo(state.savedCoordLotsGroup);

        const poly = L.polygon(data.pts, {
            color: color,
            weight: 3.5,
            fillColor: color,
            fillOpacity: 0.24
        }).addTo(itemGroup);
        poly.bindTooltip(`<b>${esc(lotName)}</b><br>Área: ${fmtArea(data.area)} · Perímetro: ${fmtDist(data.perimeter)}`, { sticky: true });

        const centLat = data.coords.reduce((s, c) => s + c.lat, 0) / nVerts;
        const centLng = data.coords.reduce((s, c) => s + c.lng, 0) / nVerts;
        const titleIcon = L.divIcon({
            className: 'lot-title-wrap',
            html: `<span class="lot-title-pill" style="border-color:${color};color:${color};">${esc(lotName)}</span>`,
            iconSize: [0, 0]
        });
        L.marker([centLat, centLng], { icon: titleIcon, interactive: false, zIndexOffset: 2050 }).addTo(itemGroup);

        for (let i = 0; i < nVerts; i++) {
            const next = (i + 1) % nVerts;
            const d = data.sides[i].d;
            const midLat = (data.coords[i].lat + data.coords[next].lat) / 2;
            const midLng = (data.coords[i].lng + data.coords[next].lng) / 2;
            const dimIcon = L.divIcon({
                className: 'lot-dim-wrap',
                html: `<span class="lot-dim-label" style="border-color:${color};color:${color};">${fmtDist(d)}</span>`,
                iconSize: [0, 0]
            });
            L.marker([midLat, midLng], { icon: dimIcon, interactive: false, zIndexOffset: 1900 }).addTo(itemGroup);
        }

        data.coords.forEach(c => {
            const pinIcon = L.divIcon({
                className: 'lot-vertex-pin-wrap',
                html: `<div class="lot-vertex-pin" style="background:${color};" title="${esc(lotName)} - Vértice V${c.v}"><span>V${c.v}</span></div>`,
                iconSize: [26, 26],
                iconAnchor: [13, 13]
            });
            const dd = `${c.lat.toFixed(6)}, ${c.lng.toFixed(6)}`;
            const utmStr = `E ${c.e.toFixed(2)} · N ${c.n.toFixed(2)}`;
            const m = L.marker(c.ll, { icon: pinIcon, zIndexOffset: 2450 }).addTo(itemGroup);
            m.bindTooltip(`<b>${esc(lotName)} — Vértice V${c.v}</b><br>UTM 22S: ${utmStr}<br>Lat/Lon: ${dd}<br><small>Clique para copiar</small>`, { direction: 'top', offset: [0, -14] });
            m.on('click', () => copyText(`${c.e.toFixed(2)}, ${c.n.toFixed(2)}`));
        });

        state.savedCoordLots.push({
            id: 'saved-lot-' + seq,
            seq,
            type: 'lot',
            name: lotName,
            color,
            coords: data.coords.map(c => ({ ...c })),
            pts: data.pts.slice(),
            area: data.area,
            perimeter: data.perimeter,
            sides: data.sides.map(s => ({ ...s })),
            cadHtml: data.cadHtml,
            group: itemGroup,
            bounds: poly.getBounds(),
            centroid: L.latLng(centLat, centLng),
            visible: true,
            expanded: false
        });

        state.coordLotGroup.clearLayers();
        state.lastLocatedLot = null;

        const nRows = state.coordVertexCount || 4;
        for (let i = 1; i <= nRows; i++) {
            if ($(`co-v${i}-a`)) $(`co-v${i}-a`).value = '';
            if ($(`co-v${i}-b`)) $(`co-v${i}-b`).value = '';
        }
        if ($('co-lot-name')) $('co-lot-name').value = '';
        const out = $('co-out');
        if (out) {
            out.innerHTML = `<div style="color:#15803d;font-weight:700;"><i class="fa-solid fa-circle-check"></i> ${esc(lotName)} salvo no mapa!</div><div class="tp-hint" style="margin:4px 0 0;">Insira os vértices da próxima matrícula/lote acima ou clique em <b>Croqui</b> abaixo para imprimir/salvar.</div>`;
        }

        if (state.savedCoordLots.filter(x => x.visible).length >= 2) {
            const allB = L.latLngBounds([]);
            state.savedCoordLots.forEach(it => {
                if (it.visible && it.bounds && it.bounds.isValid && it.bounds.isValid()) allB.extend(it.bounds);
            });
            if (allB.isValid()) map.fitBounds(allB, { padding: [65, 65], maxZoom: 19 });
        }

        renderSavedCoordLots();
        if (state.printPreview) refreshPrintFrameContent();
        toast(`${lotName} salvo no mapa! Você já pode inserir outra matrícula/lote ou gerar o croqui.`, 'ok', 3200);
    }

    function saveCurrentCoordPoint() {
        if (!state.lastLocatedPoint) {
            toast('Localize um ponto primeiro antes de salvar.', 'err');
            return;
        }
        ensureCoordLotGroup();
        const pt = state.lastLocatedPoint;
        const seq = state.savedCoordSeq++;
        const color = SAVED_LOT_COLORS[(seq - 1) % SAVED_LOT_COLORS.length];
        const ptName = `Vértice P${seq}`;

        const itemGroup = new L.FeatureGroup().addTo(state.savedCoordLotsGroup);
        const pinIcon = L.divIcon({
            className: 'lot-vertex-pin-wrap',
            html: `<div class="lot-vertex-pin" style="background:${color};" title="${esc(ptName)}"><span>P${seq}</span></div>`,
            iconSize: [28, 28],
            iconAnchor: [14, 14]
        });
        const dd = `${pt.lat.toFixed(6)}, ${pt.lng.toFixed(6)}`;
        const utmStr = `E ${pt.e.toFixed(2)} · N ${pt.n.toFixed(2)}`;
        const m = L.marker(pt.ll, { icon: pinIcon, zIndexOffset: 2480 }).addTo(itemGroup);
        m.bindTooltip(`<b>${esc(ptName)}</b><br>UTM 22S: ${utmStr}<br>Lat/Lon: ${dd}<br><small>Clique para copiar</small>`, { direction: 'top', offset: [0, -14] });
        m.on('click', () => copyText(`${pt.e.toFixed(2)}, ${pt.n.toFixed(2)}`));

        state.savedCoordLots.push({
            id: 'saved-pt-' + seq,
            seq,
            type: 'point',
            name: ptName,
            color,
            coords: [{ v: seq, e: pt.e, n: pt.n, lat: pt.lat, lng: pt.lng, ll: pt.ll }],
            pts: [pt.ll],
            area: 0,
            perimeter: 0,
            sides: [],
            group: itemGroup,
            bounds: L.latLngBounds([pt.ll, pt.ll]),
            visible: true,
            expanded: false
        });

        if (state.coordMarker) { state.coordMarker.remove(); state.coordMarker = null; }
        state.lastLocatedPoint = null;

        renderSavedCoordLots();
        toast(`${ptName} salvo no mapa! Digite ou capture outro vértice para comparar.`, 'ok', 2800);
    }

    function renderSavedCoordLots() {
        const wrap = $('co-saved-section');
        if (!wrap) return;
        const list = state.savedCoordLots || [];
        if (!list.length) {
            wrap.innerHTML = '';
            return;
        }

        const lotsForCompare = list.filter(x => x.type === 'lot').map(x => ({ name: x.name, area: x.area, perimeter: x.perimeter, color: x.color }));
        if (state.lastLocatedLot) {
            lotsForCompare.push({ name: 'Lote Atual (Em tela)', area: state.lastLocatedLot.area, perimeter: state.lastLocatedLot.perimeter, color: '#0284c7' });
        }

        let compareBanner = '';
        if (lotsForCompare.length >= 2) {
            const a = lotsForCompare[lotsForCompare.length - 2];
            const b = lotsForCompare[lotsForCompare.length - 1];
            const diffArea = b.area - a.area;
            const diffPerim = b.perimeter - a.perimeter;
            const pctArea = a.area > 0 ? ((diffArea / a.area) * 100).toFixed(2) : '0.00';
            const signA = diffArea >= 0 ? '+' : '';
            const signP = diffPerim >= 0 ? '+' : '';
            compareBanner = `
                <div class="co-compare-banner">
                    <div><i class="fa-solid fa-scale-balanced"></i> <b>Comparativo:</b> ${esc(a.name)} vs ${esc(b.name)}</div>
                    <div>• Δ Área: <b>${signA}${diffArea.toFixed(2)} m² (${signA}${pctArea}%)</b> · Δ Perímetro: <b>${signP}${diffPerim.toFixed(2)} m</b></div>
                </div>`;
        } else {
            const ptsForCompare = list.filter(x => x.type === 'point').map(x => ({ name: x.name, c: x.coords[0] }));
            if (state.lastLocatedPoint) {
                ptsForCompare.push({ name: 'Ponto Atual', c: state.lastLocatedPoint });
            }
            if (ptsForCompare.length >= 2) {
                const p1 = ptsForCompare[ptsForCompare.length - 2];
                const p2 = ptsForCompare[ptsForCompare.length - 1];
                const dist = p1.c.ll.distanceTo(p2.c.ll);
                const dE = p2.c.e - p1.c.e;
                const dN = p2.c.n - p1.c.n;
                compareBanner = `
                    <div class="co-compare-banner">
                        <div><i class="fa-solid fa-ruler-horizontal"></i> <b>Distância (${esc(p1.name)} → ${esc(p2.name)}):</b> <b>${fmtDist(dist)}</b></div>
                        <div>• ΔE: <b>${dE >= 0 ? '+' : ''}${dE.toFixed(2)} m</b> · ΔN: <b>${dN >= 0 ? '+' : ''}${dN.toFixed(2)} m</b></div>
                    </div>`;
            }
        }

        wrap.innerHTML = `
            <div class="co-saved-wrap">
                <div class="co-saved-header">
                    <span><i class="fa-solid fa-layer-group"></i> Matrículas / Lotes Salvos (${list.length})</span>
                    <div class="co-saved-actions">
                        <button type="button" class="co-mini-btn" id="co-saved-to-print" style="background:#0f766e;color:#fff;border-color:#0f766e;" title="Abrir Croqui de Impressão / PDF com todas as matrículas visíveis"><i class="fa-solid fa-print"></i> Croqui</button>
                        <button type="button" class="co-mini-btn" id="co-fit-all-saved" title="Enquadrar todos os lotes/vértices salvos no mapa"><i class="fa-solid fa-expand"></i> Ver Todos</button>
                        <button type="button" class="co-mini-btn danger" id="co-clear-all-saved" title="Remover todos os salvos"><i class="fa-solid fa-trash"></i></button>
                    </div>
                </div>
                ${compareBanner}
                <div id="co-saved-items-list">
                    ${list.map((item, idx) => {
                        if (item.type === 'point') {
                            const c = item.coords[0];
                            return `
                                <div class="co-saved-item ${item.visible ? '' : 'hidden-map'}" style="border-left-color:${item.color};" data-idx="${idx}">
                                    <div class="co-saved-top">
                                        <div class="co-saved-title">
                                            <span class="co-saved-dot" style="background:${item.color};"></span>
                                            <span>${esc(item.name)}</span>
                                        </div>
                                        <div class="co-saved-actions">
                                            <button type="button" class="co-mini-btn" data-act="zoom" data-idx="${idx}" title="Focar neste vértice"><i class="fa-solid fa-magnifying-glass-location"></i></button>
                                            <button type="button" class="co-mini-btn" data-act="vis" data-idx="${idx}" title="Mostrar / Ocultar no mapa"><i class="fa-solid ${item.visible ? 'fa-eye' : 'fa-eye-slash'}"></i></button>
                                            <button type="button" class="co-mini-btn danger" data-act="del" data-idx="${idx}" title="Excluir"><i class="fa-solid fa-trash-can"></i></button>
                                        </div>
                                    </div>
                                    <div class="co-saved-meta">
                                        <span>UTM: <b>E ${c.e.toFixed(2)} · N ${c.n.toFixed(2)}</b></span>
                                        <span>Lat/Lon: <b>${c.lat.toFixed(6)}, ${c.lng.toFixed(6)}</b></span>
                                    </div>
                                </div>`;
                        }
                        return `
                            <div class="co-saved-item ${item.visible ? '' : 'hidden-map'}" style="border-left-color:${item.color};" data-idx="${idx}">
                                <div class="co-saved-top">
                                    <div class="co-saved-title">
                                        <span class="co-saved-dot" style="background:${item.color};"></span>
                                        <span>${esc(item.name)}</span>
                                    </div>
                                    <div class="co-saved-actions">
                                        <button type="button" class="co-mini-btn" data-act="zoom" data-idx="${idx}" title="Focar neste lote"><i class="fa-solid fa-magnifying-glass-location"></i></button>
                                        <button type="button" class="co-mini-btn" data-act="table" data-idx="${idx}" title="Ver / Ocultar coordenadas dos vértices"><i class="fa-solid fa-table-list"></i></button>
                                        <button type="button" class="co-mini-btn" data-act="load" data-idx="${idx}" title="Carregar estas coordenadas nos campos de edição"><i class="fa-solid fa-pen-to-square"></i></button>
                                        <button type="button" class="co-mini-btn" data-act="vis" data-idx="${idx}" title="Mostrar / Ocultar no mapa"><i class="fa-solid ${item.visible ? 'fa-eye' : 'fa-eye-slash'}"></i></button>
                                        <button type="button" class="co-mini-btn danger" data-act="del" data-idx="${idx}" title="Excluir"><i class="fa-solid fa-trash-can"></i></button>
                                    </div>
                                </div>
                                <div class="co-saved-meta">
                                    <span>Área: <b>${fmtArea(item.area)}</b></span>
                                    <span>Perímetro: <b>${fmtDist(item.perimeter)}</b></span>
                                </div>
                                ${item.expanded ? `
                                    <div class="co-table-wrap" style="margin-top:6px;margin-bottom:0;">
                                        <table class="co-table">
                                            <thead>
                                                <tr><th>V</th><th>Este (E)</th><th>Norte (N)</th><th>Lado</th></tr>
                                            </thead>
                                            <tbody>
                                                ${item.coords.map((c, i) => `<tr>
                                                    <td><b style="color:${item.color};">V${c.v}</b></td>
                                                    <td>${c.e.toFixed(2)}</td>
                                                    <td>${c.n.toFixed(2)}</td>
                                                    <td>V${c.v}–V${item.sides[i].to}: <b>${fmtDist(item.sides[i].d)}</b></td>
                                                </tr>`).join('')}
                                            </tbody>
                                        </table>
                                    </div>
                                ` : ''}
                            </div>`;
                    }).join('')}
                </div>
            </div>`;

        $('co-saved-to-print').addEventListener('click', openCroquiForLots);

        $('co-fit-all-saved').addEventListener('click', () => {
            const bounds = L.latLngBounds([]);
            list.forEach(item => {
                if (item.visible && item.bounds) bounds.extend(item.bounds);
            });
            if (state.coordLotGroup && state.coordLotGroup.getLayers().length) {
                bounds.extend(state.coordLotGroup.getBounds());
            }
            if (bounds.isValid()) {
                map.fitBounds(bounds, { padding: [60, 60], maxZoom: 19 });
            }
        });

        $('co-clear-all-saved').addEventListener('click', () => {
            if (state.savedCoordLotsGroup) state.savedCoordLotsGroup.clearLayers();
            state.savedCoordLots = [];
            renderSavedCoordLots();
            toast('Todos os lotes/vértices salvos foram removidos.', 'info', 1800);
        });

        wrap.querySelectorAll('[data-act]').forEach(btn => {
            btn.addEventListener('click', () => {
                const act = btn.getAttribute('data-act');
                const idx = parseInt(btn.getAttribute('data-idx'), 10);
                const item = state.savedCoordLots[idx];
                if (!item) return;

                if (act === 'zoom') {
                    if (item.type === 'point') {
                        map.flyTo(item.coords[0].ll, Math.max(map.getZoom(), 18), { duration: 0.9 });
                    } else {
                        map.fitBounds(item.bounds, { padding: [55, 55], maxZoom: 19 });
                    }
                } else if (act === 'table') {
                    item.expanded = !item.expanded;
                    renderSavedCoordLots();
                } else if (act === 'load') {
                    const isUtm = $('co-mode') ? $('co-mode').value === 'utm' : true;
                    const vals = item.coords.map(c => ({
                        a: isUtm ? c.e.toFixed(2) : c.lat.toFixed(6),
                        b: isUtm ? c.n.toFixed(2) : c.lng.toFixed(6)
                    }));
                    setVertexRowCount(Math.max(4, item.coords.length), vals);
                    toast(`Coordenadas de ${item.name} carregadas nos campos!`, 'info', 2000);
                } else if (act === 'vis') {
                    item.visible = !item.visible;
                    if (item.visible) {
                        state.savedCoordLotsGroup.addLayer(item.group);
                    } else {
                        state.savedCoordLotsGroup.removeLayer(item.group);
                    }
                    renderSavedCoordLots();
                } else if (act === 'del') {
                    state.savedCoordLotsGroup.removeLayer(item.group);
                    state.savedCoordLots.splice(idx, 1);
                    renderSavedCoordLots();
                    toast(`${item.name} removido.`, 'info', 1600);
                }
            });
        });
    }

    function clearCoordLot() {
        if (state.coordLotGroup) state.coordLotGroup.clearLayers();
        if (state.coordMarker) { state.coordMarker.remove(); state.coordMarker = null; }
        if (state.coordTempGroup) state.coordTempGroup.clearLayers();
        state.lastLocatedLot = null;
        state.lastLocatedPoint = null;
        const out = $('co-out');
        if (out) out.innerHTML = 'Nenhum lote ou coordenada localizado.';
        renderSavedCoordLots();
        toast('Visualização ativa limpa (os lotes salvos permanecem no mapa).', 'info', 1800);
    }

    function showCoordInfo(latlng, flyTo) {
        ensureCoordLotGroup();
        if (state.coordLotGroup) state.coordLotGroup.clearLayers();
        const u = toUTM22S(latlng.lat, latlng.lng);
        const dd = `${latlng.lat.toFixed(6)}, ${latlng.lng.toFixed(6)}`;
        const utm = `E ${u.x} N ${u.y}`;
        const cadMatches = identifyLotCadastre(latlng);
        const cadPopup = cadMatches.length
            ? '<br>' + cadMatches.map(m => `<b>${esc(m.title)}:</b> ${esc(m.name)}`).join('<br>')
            : '';
        if (state.coordMarker) state.coordMarker.remove();
        state.coordMarker = L.marker(latlng).addTo(state.coordLotGroup)
            .bindPopup(`<b>Ponto / Lote Localizado</b><br>Lat/Lon: ${dd}<br>UTM 22S: ${utm}${cadPopup}`)
            .openPopup();
        if (flyTo) map.flyTo(latlng, Math.max(map.getZoom(), 19), { duration: 1 });

        state.lastLocatedPoint = {
            lat: latlng.lat,
            lng: latlng.lng,
            e: parseFloat(u.x),
            n: parseFloat(u.y),
            ll: latlng
        };
        state.lastLocatedLot = null;

        const cadHtml = cadMatches.length
            ? `<div class="co-cad-info" style="margin-top:6px;"><i class="fa-solid fa-circle-info"></i> ${cadMatches.map(m => `<b>${esc(m.title)}:</b> ${esc(m.name)}`).join(' · ')}</div>`
            : '';

        const out = $('co-out');
        if (out) {
            out.innerHTML = `<div><b>Lat/Lon:</b> ${dd} <button type="button" class="mini-copy" data-c="${dd}" title="Copiar"><i class="fa-regular fa-copy"></i></button></div>
                <div><b>UTM 22S:</b> ${utm} <button type="button" class="mini-copy" data-c="${u.x}, ${u.y}" title="Copiar"><i class="fa-regular fa-copy"></i></button></div>
                ${cadHtml}
                <div class="tp-row two" style="margin-top:8px; margin-bottom:0;">
                    <button type="button" class="tp-btn primary" id="co-save-pt"><i class="fa-solid fa-floppy-disk"></i> Salvar Ponto</button>
                    <button type="button" class="tp-btn danger" id="co-clear-pt"><i class="fa-solid fa-trash-can"></i> Limpar</button>
                </div>`;
            out.querySelectorAll('.mini-copy').forEach(b => b.addEventListener('click', () => copyText(b.dataset.c)));
            $('co-save-pt').addEventListener('click', saveCurrentCoordPoint);
            $('co-clear-pt').addEventListener('click', clearCoordLot);
        }
        renderSavedCoordLots();
    }

    function goToCoord() {
        const rawA = $('co-a').value.trim();
        const rawB = $('co-b').value.trim();
        if (rawA && !rawB) {
            const pair = parseSinglePairText(rawA);
            if (pair) {
                $('co-a').value = pair.a;
                $('co-b').value = pair.b;
            }
        }
        const a = num($('co-a').value), b = num($('co-b').value);
        if (!isFinite(a) || !isFinite(b)) { toast('Informe um par de coordenadas válido.', 'err'); return; }
        let ll;
        if ($('co-mode').value === 'utm') {
            if (a < 100000 || a > 900000 || b < 6000000 || b > 8000000) { toast('Valores UTM fora da faixa esperada (E 100000–900000, N 6000000–8000000).', 'err'); return; }
            ll = fromUTM22S(a, b);
        } else {
            if (Math.abs(a) > 90 || Math.abs(b) > 180) { toast('Latitude/longitude inválidas.', 'err'); return; }
            ll = { lat: a, lng: b };
        }
        showCoordInfo(L.latLng(ll.lat, ll.lng), true);
    }

    function togglePick(mode) {
        mode = mode || state.coordTab || 'single';
        const isLot = mode === 'lot';
        const btn = isLot ? $('co-pick-lot') : $('co-pick');
        const targetCount = state.coordVertexCount || 4;

        if (state.coordPickMode === mode) {
            stopPick();
            return;
        }
        stopPick();

        window.GEO_TOOL_BUSY = true;
        state.coordPickMode = mode;
        state.coordPickPts = [];
        ensureCoordLotGroup();
        if (state.coordTempGroup) state.coordTempGroup.clearLayers();
        map.getContainer().classList.add('pick-cursor');

        if (btn) {
            btn.classList.add('active');
            btn.innerHTML = isLot
                ? `<i class="fa-solid fa-hand-pointer"></i> Clique no Vértice V1... (0/${targetCount})`
                : '<i class="fa-solid fa-hand-pointer"></i> Clique no mapa... (clique p/ parar)';
        }

        state.pickHandler = e => {
            const ll = (state.activeSnap && state.snapOn) ? state.activeSnap.ll : e.latlng;
            if (!isLot) {
                showCoordInfo(ll, false);
                const isUtm = $('co-mode').value === 'utm';
                if (isUtm) {
                    const u = toUTM22S(ll.lat, ll.lng);
                    $('co-a').value = u.x;
                    $('co-b').value = u.y;
                } else {
                    $('co-a').value = ll.lat.toFixed(6);
                    $('co-b').value = ll.lng.toFixed(6);
                }
                stopPick();
                return;
            }

            const currentTarget = state.coordVertexCount || 4;
            state.coordPickPts.push(ll);
            const idx = state.coordPickPts.length;
            const isUtm = $('co-mode').value === 'utm';
            if (isUtm) {
                const u = toUTM22S(ll.lat, ll.lng);
                if ($(`co-v${idx}-a`)) $(`co-v${idx}-a`).value = u.x;
                if ($(`co-v${idx}-b`)) $(`co-v${idx}-b`).value = u.y;
            } else {
                if ($(`co-v${idx}-a`)) $(`co-v${idx}-a`).value = ll.lat.toFixed(6);
                if ($(`co-v${idx}-b`)) $(`co-v${idx}-b`).value = ll.lng.toFixed(6);
            }

            const tempIcon = L.divIcon({
                className: 'lot-vertex-pin-wrap',
                html: `<div class="lot-vertex-pin" style="background:#0ea5e9;"><span>V${idx}</span></div>`,
                iconSize: [26, 26],
                iconAnchor: [13, 13]
            });
            L.marker(ll, { icon: tempIcon, zIndexOffset: 2400, interactive: false }).addTo(state.coordTempGroup);

            if (idx > 1) {
                L.polyline([state.coordPickPts[idx - 2], ll], { color: '#0ea5e9', weight: 2.5, dashArray: '4, 4', interactive: false }).addTo(state.coordTempGroup);
            }

            if (idx < currentTarget) {
                if (btn) btn.innerHTML = `<i class="fa-solid fa-hand-pointer"></i> Clique no Vértice V${idx + 1}... (${idx}/${currentTarget})`;
            } else {
                stopPick();
                toast(`${currentTarget} vértices capturados! Gerando lote...`, 'ok', 2000);
                locateLot();
            }
        };

        map.on('click', state.pickHandler);
    }

    function stopPick() {
        if (state.pickHandler) map.off('click', state.pickHandler);
        state.pickHandler = null;
        state.coordPickMode = null;
        state.coordPickPts = [];
        if (state.coordTempGroup) state.coordTempGroup.clearLayers();
        window.GEO_TOOL_BUSY = !!state.drawMode;
        map.getContainer().classList.remove('pick-cursor');

        const btnSingle = $('co-pick');
        if (btnSingle) {
            btnSingle.classList.remove('active');
            btnSingle.innerHTML = '<i class="fa-solid fa-crosshairs"></i> Ativar captura por clique';
        }
        const btnLot = $('co-pick-lot');
        if (btnLot) {
            const n = state.coordVertexCount || 4;
            btnLot.classList.remove('active');
            btnLot.innerHTML = `<i class="fa-solid fa-crosshairs"></i> Capturar ${n} vértices por clique`;
        }
    }
    /* ---------- MOTOR DE DESENHO, ANOTAÇÃO E EXPORTAÇÃO ---------- */
    function ensureDrawnGroup() {
        if (!state.drawnItems) {
            state.drawnItems = new L.FeatureGroup().addTo(map);
        }
        if (!state.drawVerts) {
            state.drawVerts = new L.LayerGroup().addTo(map);
        }
        if (!state.drawLiveDims) {
            state.drawLiveDims = new L.LayerGroup().addTo(map);
        }
        if (!state.drawnDimsGroup) {
            state.drawnDimsGroup = new L.LayerGroup().addTo(map);
            map.on('zoomend', () => {
                if (state.drawnList && state.drawnList.some(l => l instanceof L.Polygon)) {
                    refreshDrawnDecorations();
                }
            });
        }
        if (!state.vertexGroup) {
            state.vertexGroup = new L.LayerGroup().addTo(map);
        }
    }

    function computePolygonMetrics(pts) {
        const clean = [];
        (pts || []).forEach(p => {
            if (!p) return;
            const ll = L.latLng(p.lat, p.lng);
            clean.push(ll);
        });
        if (clean.length >= 2) {
            const f = clean[0], l = clean[clean.length - 1];
            if (Math.hypot(f.lat - l.lat, f.lng - l.lng) < 1e-8) clean.pop();
        }
        const nVerts = clean.length;
        const coords = clean.map((ll, i) => {
            const u = toUTM22S(ll.lat, ll.lng);
            return { v: i + 1, e: parseFloat(u.x), n: parseFloat(u.y), lat: ll.lat, lng: ll.lng, ll };
        });
        const sides = [];
        let perimeter = 0;
        let areaShoelace = 0;
        for (let i = 0; i < nVerts; i++) {
            const next = (i + 1) % nVerts;
            const d = coords[i].ll.distanceTo(coords[next].ll);
            perimeter += d;
            sides.push({
                from: coords[i].v,
                to: coords[next].v,
                d,
                midLat: (coords[i].lat + coords[next].lat) / 2,
                midLng: (coords[i].lng + coords[next].lng) / 2
            });
            areaShoelace += (coords[i].e * coords[next].n) - (coords[next].e * coords[i].n);
        }
        const area = Math.abs(areaShoelace) / 2.0;
        const centroid = nVerts
            ? L.latLng(
                coords.reduce((s, c) => s + c.lat, 0) / nVerts,
                coords.reduce((s, c) => s + c.lng, 0) / nVerts
            )
            : L.latLng(0, 0);
        return { coords, pts: clean, sides, perimeter, area, centroid };
    }

    function outwardEdgeOffset(a, b, refPt, distPx) {
        if (!window.map) return { ox: 0, oy: 0, segPx: 0 };
        const pa = map.latLngToContainerPoint(a);
        const pb = map.latLngToContainerPoint(b);
        const pr = refPt ? map.latLngToContainerPoint(refPt) : null;
        const edx = pb.x - pa.x, edy = pb.y - pa.y;
        const len = Math.hypot(edx, edy);
        if (len < 1) return { ox: 0, oy: 0, segPx: 0 };
        let nx = -edy / len, ny = edx / len;
        if (pr) {
            const mx = (pa.x + pb.x) / 2, my = (pa.y + pb.y) / 2;
            if (nx * (mx - pr.x) + ny * (my - pr.y) < 0) { nx = -nx; ny = -ny; }
        }
        return { ox: Math.round(nx * distPx), oy: Math.round(ny * distPx), segPx: len };
    }

    function refreshDrawnDecorations() {
        if (!state.drawnDimsGroup || !window.map) return;
        state.drawnDimsGroup.clearLayers();
        (state.drawnList || []).forEach(l => {
            if (!(l instanceof L.Polygon) || !l.getLatLngs) return;
            const ring = l.getLatLngs()[0] || [];
            if (ring.length < 3) return;
            const m = computePolygonMetrics(ring);
            l._lotMeta = m;
            const col = l._color || '#e63946';

            const occupied = [];
            const overlaps = b => occupied.some(o => !(b.x2 < o.x1 || b.x1 > o.x2 || b.y2 < o.y1 || b.y1 > o.y2));
            const sPts = m.pts.map(ll => map.latLngToContainerPoint(ll));
            sPts.forEach(p => occupied.push({ x1: p.x - 14, y1: p.y - 14, x2: p.x + 14, y2: p.y + 14 }));

            m.sides.forEach((s, idx) => {
                const a = m.pts[idx], b = m.pts[(idx + 1) % m.pts.length];
                const pa = sPts[idx], pb = sPts[(idx + 1) % sPts.length];
                const segPx = Math.hypot(pb.x - pa.x, pb.y - pa.y);
                const offDist = segPx < 85 ? 21 : 16;
                const { ox, oy } = outwardEdgeOffset(a, b, m.centroid, offDist);
                const mx = (pa.x + pb.x) / 2 + ox;
                const my = (pa.y + pb.y) / 2 + oy;
                const txt = fmtDist(s.d);
                const hw = Math.max(24, txt.length * 3.8 + 8);
                occupied.push({ x1: mx - hw, y1: my - 11, x2: mx + hw, y2: my + 11 });

                const dimIcon = L.divIcon({
                    className: 'draw-dim-wrap',
                    html: `<span class="draw-dim-label" style="border-color:${col};color:${col};transform:translate(calc(-50% + ${ox}px), calc(-50% + ${oy}px));">${txt}</span>`,
                    iconSize: [0, 0]
                });
                L.marker([s.midLat, s.midLng], { icon: dimIcon, interactive: false, zIndexOffset: 2000 }).addTo(state.drawnDimsGroup);
            });

            const cp = map.latLngToContainerPoint(m.centroid);
            const minX = Math.min(...sPts.map(p => p.x)), maxX = Math.max(...sPts.map(p => p.x));
            const minY = Math.min(...sPts.map(p => p.y)), maxY = Math.max(...sPts.map(p => p.y));
            const sumTitle = esc(l._note || l._typeLabel || 'Polígono');
            const sumMetrics = `${fmtArea(m.area)} · Perím. ${fmtDist(m.perimeter)}`;
            const pillW = Math.max(sumTitle.length * 6.5, sumMetrics.length * 6.0, 120) + 20;
            const pillH = 34;

            const candidates = [];
            if ((maxX - minX) >= pillW + 12 && (maxY - minY) >= 48) {
                candidates.push([0, 0]);
            }
            candidates.push(
                [0, Math.round((maxY - cp.y) + 48)],
                [0, Math.round((minY - cp.y) - 48)],
                [Math.round((maxX - cp.x) + pillW / 2 + 28), 0],
                [Math.round((minX - cp.x) - pillW / 2 - 28), 0]
            );
            let sx = candidates[0][0], sy = candidates[0][1];
            for (const [cxOff, cyOff] of candidates) {
                const bx = cp.x + cxOff, by = cp.y + cyOff;
                const box = { x1: bx - pillW / 2, y1: by - pillH / 2, x2: bx + pillW / 2, y2: by + pillH / 2 };
                if (!overlaps(box)) { sx = cxOff; sy = cyOff; break; }
            }

            const summaryIcon = L.divIcon({
                className: 'draw-poly-summary-wrap',
                html: `<div class="draw-poly-summary-pill" style="border-color:${col};transform:translate(calc(-50% + ${sx}px), calc(-50% + ${sy}px));"><span class="dps-title">${sumTitle}</span><span class="dps-metrics">${sumMetrics}</span></div>`,
                iconSize: [0, 0]
            });
            L.marker(m.centroid, { icon: summaryIcon, interactive: false, zIndexOffset: 2150 }).addTo(state.drawnDimsGroup);
        });
    }

    /* ---------- VÉRTICES E COORDENADAS DOS DESENHOS ---------- */
    function getVertices(l) {
        const flat = arr => Array.isArray(arr) ? arr.reduce((a, x) => a.concat(Array.isArray(x) ? flat(x) : [x]), []) : [arr];
        if (l instanceof L.Circle || l instanceof L.Marker) return [l.getLatLng()];
        if (l.getLatLngs) {
            let pts = flat(l.getLatLngs());
            // remove vértice de fechamento duplicado
            if (l instanceof L.Polygon && pts.length > 1 && pts[0].equals(pts[pts.length - 1])) pts = pts.slice(0, -1);
            return pts;
        }
        return [];
    }

    function vertexRows() {
        const rows = [];
        state.drawnList.forEach(l => {
            getVertices(l).forEach((ll, i) => {
                const u = toUTM22S(ll.lat, ll.lng);
                rows.push({ nome: l._note || l._typeLabel, tipo: l._typeLabel, v: i + 1, lat: ll.lat, lng: ll.lng, e: u.x, n: u.y });
            });
        });
        return rows;
    }

    function refreshVertices() {
        if (!state.vertexGroup) return;
        state.vertexGroup.clearLayers();
        if (!state.showVerts) return;
        state.drawnList.forEach(l => {
            if (l instanceof L.Marker && l._isText) return;
            const isPoly = (l instanceof L.Polygon);
            const col = l._color || '#e63946';
            getVertices(l).forEach((ll, i) => {
                const u = toUTM22S(ll.lat, ll.lng);
                const dd = `${ll.lat.toFixed(6)}, ${ll.lng.toFixed(6)}`;
                let m;
                if (isPoly) {
                    const pinIcon = L.divIcon({
                        className: 'draw-vpin-wrap is-interactive',
                        html: `<div class="draw-vpin" style="background:${col};">V${i + 1}</div>`,
                        iconSize: [22, 22],
                        iconAnchor: [11, 11]
                    });
                    m = L.marker(ll, { icon: pinIcon, zIndexOffset: 2400 });
                    m._isDrawnPolyVertex = true;
                } else {
                    m = L.circleMarker(ll, { radius: 6, color: '#111827', weight: 2, fillColor: '#fde047', fillOpacity: 1, bubblingMouseEvents: false });
                }
                m.bindTooltip(`<b>${esc(l._note || l._typeLabel)} · V${i + 1}</b><br>Lat/Lon: ${dd}<br>UTM 22S: E ${u.x} N ${u.y}<br><small>Clique para copiar</small>`, { direction: 'top', offset: [0, -10] });
                m.on('click', () => copyText(dd));
                state.vertexGroup.addLayer(m);
            });
        });
    }

    function buildCoordTable() {
        const rows = vertexRows();
        const out = $('vx-out');
        if (!out) return;
        if (!rows.length) { out.innerHTML = '<div class="tp-hint">Desenhe ao menos uma poligonal, linha ou ponto para gerar as coordenadas.</div>'; return; }
        const f = n => n.toFixed(6);
        out.innerHTML = `<div class="vx-table-wrap"><table class="vx-table"><thead><tr><th>Desenho</th><th>V</th><th>Latitude</th><th>Longitude</th><th>UTM E</th><th>UTM N</th></tr></thead><tbody>${
            rows.map(r => `<tr><td>${esc(r.nome)}</td><td>${r.v}</td><td>${f(r.lat)}</td><td>${f(r.lng)}</td><td>${r.e}</td><td>${r.n}</td></tr>`).join('')
        }</tbody></table></div>
        <div class="tp-row three">
            <button type="button" class="tp-btn" id="vx-copy"><i class="fa-regular fa-copy"></i> Copiar</button>
            <button type="button" class="tp-btn" id="vx-csv"><i class="fa-solid fa-file-csv"></i> CSV</button>
            <button type="button" class="tp-btn" id="vx-txt"><i class="fa-solid fa-file-lines"></i> TXT</button>
        </div>
        <div class="tp-row"><button type="button" class="tp-btn danger" id="vx-clear"><i class="fa-solid fa-eraser"></i> Limpar coordenadas geradas</button></div>`;
        $('vx-clear').addEventListener('click', () => { out.innerHTML = ''; toast('Coordenadas geradas foram removidas.', 'info', 2200); });
        const sep = '\t';
        const header = ['Desenho', 'Vertice', 'Latitude', 'Longitude', 'UTM_E_22S', 'UTM_N_22S'];
        const lines = rows.map(r => [r.nome, r.v, f(r.lat), f(r.lng), r.e, r.n]);
        $('vx-copy').addEventListener('click', () => copyText([header.join(sep)].concat(lines.map(x => x.join(sep))).join('\n')));
        $('vx-csv').addEventListener('click', () => download('vertices_matinhos.csv', '\ufeff' + [header.join(';')].concat(lines.map(x => x.map(c => `"${String(c).replace(/"/g, '""')}"`).join(';'))).join('\r\n'), 'text/csv;charset=utf-8'));
        $('vx-txt').addEventListener('click', () => download('vertices_matinhos.txt', [header.join(sep)].concat(lines.map(x => x.join(sep))).join('\r\n'), 'text/plain;charset=utf-8'));
    }

    /* ---------- ADERÊNCIA (SNAP MAGNÉTICO DE ALTO DESEMPENHO) ---------- */
    function ensureSnapPane() {
        if (!map || map.getPane('snapPane')) return;
        const pane = map.createPane('snapPane');
        pane.style.zIndex = '750';
        pane.style.pointerEvents = 'none';
    }

    function ringsOf(l) {
        const out = [];
        const isCoord = x => x && (x instanceof L.LatLng || (typeof x.lat === 'number' && typeof x.lng === 'number'));
        const walk = a => {
            if (!Array.isArray(a) || !a.length) return;
            if (isCoord(a[0])) {
                out.push(a.map(p => (p instanceof L.LatLng) ? p : L.latLng(p.lat, p.lng)));
            } else {
                a.forEach(walk);
            }
        };
        if (l.getLatLngs) walk(l.getLatLngs());
        else if (l.getLatLng) {
            const ll = l.getLatLng();
            if (ll) out.push([ll instanceof L.LatLng ? ll : L.latLng(ll.lat, ll.lng)]);
        }
        return out;
    }

    function findSnap(latlng) {
        if (!state.snapOn || !map) return null;
        const p = map.latLngToContainerPoint(latlng);
        const tol = state.snapTol || 18;
        const edges = state.snapMode === 'both';

        // Caixa delimitadora geográfica ao redor do cursor (+/- tol px) para descarte instantâneo
        const pSw = map.containerPointToLatLng(L.point(p.x - tol, p.y + tol));
        const pNe = map.containerPointToLatLng(L.point(p.x + tol, p.y - tol));
        const searchBounds = L.latLngBounds(pSw, pNe);

        let bestV = null, bestVd = Infinity, isStart = false;
        let bestE = null, bestEd = Infinity;

        // 1. Prioridade máxima: vértices do desenho ativo (e fechamento automático de polígono no 1º vértice)
        if (state.drawPts && state.drawPts.length) {
            const pts = state.drawPts;
            if (state.drawMode === 'polygon' && pts.length >= 3) {
                const p0 = pts[0];
                const p0Cp = map.latLngToContainerPoint(p0);
                const d0 = p0Cp.distanceTo(p);
                if (d0 <= tol + 5) {
                    bestV = p0;
                    bestVd = d0;
                    isStart = true;
                }
            }
            if (!isStart) {
                for (let i = 0; i < pts.length; i++) {
                    const pt = pts[i];
                    if (searchBounds.contains(pt)) {
                        const cp = map.latLngToContainerPoint(pt);
                        const d = cp.distanceTo(p);
                        if (d < bestVd && d <= tol) {
                            bestVd = d;
                            bestV = pt;
                            if (i === 0 && state.drawMode === 'polygon' && pts.length >= 3) isStart = true;
                        }
                    }
                }
            }
        }

        // Teste de anel de coordenadas com descarte espacial prévio (apenas projeta se dentro do searchBounds)
        const testRing = (pts, closed) => {
            if (!pts || !pts.length) return;
            const len = pts.length;
            for (let i = 0; i < len; i++) {
                const pt = pts[i];
                if (searchBounds.contains(pt)) {
                    const cp = map.latLngToContainerPoint(pt);
                    const d = cp.distanceTo(p);
                    if (d < bestVd && d <= tol) {
                        bestVd = d;
                        bestV = pt;
                        isStart = false;
                    }
                }
                if (edges) {
                    let next = null;
                    if (i + 1 < len) next = pts[i + 1];
                    else if (closed && len > 2) next = pts[0];
                    if (next) {
                        const segBounds = L.latLngBounds(pt, next);
                        if (searchBounds.intersects(segBounds)) {
                            const cp1 = map.latLngToContainerPoint(pt);
                            const cp2 = map.latLngToContainerPoint(next);
                            const c = L.LineUtil.closestPointOnSegment(p, cp1, cp2);
                            const dd = c.distanceTo(p);
                            if (dd < bestEd && dd <= tol) {
                                bestEd = dd;
                                bestE = map.containerPointToLatLng(c);
                            }
                        }
                    }
                }
            }
        };

        const testFeatureLayer = l => {
            if (!l) return;
            if (l.getBounds) {
                try {
                    const b = l.getBounds();
                    if (b && b.isValid && b.isValid() && !searchBounds.intersects(b)) return;
                } catch (_) {}
            }
            const closed = l instanceof L.Polygon;
            const rings = ringsOf(l);
            for (let r = 0; r < rings.length; r++) testRing(rings[r], closed);
        };

        // 2. Camadas vetoriais ligadas no mapa (Loteamentos, Zoneamento, Bairros, etc.)
        if (typeof layersMap !== 'undefined' && layersMap) {
            Object.values(layersMap).forEach(g => {
                if (g && map.hasLayer(g)) {
                    if (g.getBounds) {
                        try {
                            const gb = g.getBounds();
                            if (gb && gb.isValid && gb.isValid() && !searchBounds.intersects(gb)) return;
                        } catch (_) {}
                    }
                    if (g.eachLayer) g.eachLayer(testFeatureLayer);
                }
            });
        }

        // 3. Desenhos já criados e salvos no mapa
        if (state.drawnList && state.drawnList.length) {
            state.drawnList.forEach(l => {
                if (l instanceof L.Circle || l._isText) return;
                testFeatureLayer(l);
            });
        }

        // 4. Matrículas / lotes salvos e lote ativo (Buscar Coordenadas)
        if (state.savedCoordLots && state.savedCoordLots.length) {
            state.savedCoordLots.forEach(it => {
                if (!it.visible || !it.pts || !it.pts.length) return;
                testRing(it.pts, it.type === 'lot');
            });
        }
        if (state.lastLocatedLot && state.lastLocatedLot.pts && state.lastLocatedLot.pts.length) {
            testRing(state.lastLocatedLot.pts, true);
        }

        if (bestV && bestVd <= (isStart ? tol + 5 : tol)) {
            return { ll: bestV, kind: 'vertex', isStartPoint: isStart, dist: bestVd };
        }
        if (bestE && bestEd <= tol) {
            return { ll: bestE, kind: 'edge', isStartPoint: false, dist: bestEd };
        }
        return null;
    }

    function snapLatLng(latlng) {
        if (!state.snapOn) return latlng;
        const t = state.activeSnap || findSnap(latlng);
        return t ? t.ll : latlng;
    }

    function showSnapMarker(t) {
        ensureSnapPane();
        if (!t) {
            if (state.snapMarker) { state.snapMarker.remove(); state.snapMarker = null; }
            if (state.snapBadge) { state.snapBadge.remove(); state.snapBadge = null; }
            return;
        }

        let color = '#d946ef';
        let fillColor = '#ffffff';
        let fillOpacity = 0.95;
        let radius = 7.5;
        let weight = 2.5;
        let label = 'Vértice';
        let badgeCls = 'vertex';

        if (t.isStartPoint) {
            color = '#10b981';
            fillColor = '#10b981';
            fillOpacity = 0.45;
            radius = 9.5;
            weight = 3;
            label = 'Fechar Polígono';
            badgeCls = 'start-pt';
        } else if (t.kind === 'edge') {
            color = '#7c3aed';
            fillColor = '#7c3aed';
            fillOpacity = 0.25;
            radius = 6;
            weight = 2.5;
            label = 'Aresta';
            badgeCls = 'edge';
        }

        const markerStyle = {
            pane: 'snapPane',
            radius,
            color,
            weight,
            fillColor,
            fillOpacity,
            interactive: false
        };

        if (!state.snapMarker) {
            state.snapMarker = L.circleMarker(t.ll, markerStyle).addTo(map);
        } else {
            state.snapMarker.setLatLng(t.ll);
            state.snapMarker.setStyle(markerStyle);
        }

        const icon = L.divIcon({
            className: 'snap-badge-icon',
            html: `<div class="snap-tooltip ${badgeCls}"><span>${label}</span></div>`,
            iconSize: [0, 0],
            iconAnchor: [-10, 10]
        });

        if (!state.snapBadge) {
            state.snapBadge = L.marker(t.ll, { pane: 'snapPane', icon, interactive: false }).addTo(map);
        } else {
            state.snapBadge.setLatLng(t.ll);
            state.snapBadge.setIcon(icon);
        }
    }

    /* ---------- EXTRAÇÃO DE VÉRTICES DE LOTES, ZONAS E DEMAIS CAMADAS ---------- */
    function geomRings(g) {
        const out = [];
        if (!g) return out;
        const clean = r => (r.length > 1 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1]) ? r.slice(0, -1) : r;
        switch (g.type) {
            case 'Point': out.push({ parte: 1, anel: 1, pts: [g.coordinates] }); break;
            case 'MultiPoint': g.coordinates.forEach((c, i) => out.push({ parte: i + 1, anel: 1, pts: [c] })); break;
            case 'LineString': out.push({ parte: 1, anel: 1, pts: g.coordinates }); break;
            case 'MultiLineString': g.coordinates.forEach((r, i) => out.push({ parte: i + 1, anel: 1, pts: r })); break;
            case 'Polygon': g.coordinates.forEach((r, j) => out.push({ parte: 1, anel: j + 1, pts: clean(r) })); break;
            case 'MultiPolygon': g.coordinates.forEach((poly, i) => poly.forEach((r, j) => out.push({ parte: i + 1, anel: j + 1, pts: clean(r) }))); break;
            case 'GeometryCollection': (g.geometries || []).forEach(x => geomRings(x).forEach(r => out.push(r))); break;
            default: break;
        }
        return out;
    }

    function featureVertexRows(feature, camada) {
        const nome = featureName(feature.properties, null);
        const rows = [];
        geomRings(feature.geometry).forEach(r => r.pts.forEach((c, i) => {
            const u = toUTM22S(c[1], c[0]);
            rows.push({
                camada,
                nome,
                anel: `${r.parte}.${r.anel}`,
                v: i + 1,
                lat: c[1],
                lng: c[0],
                e: u.x,
                n: u.y,
                e_num: u.easting,
                n_num: u.northing,
                feature
            });
        }));
        return rows;
    }

    function extractableLayers() {
        const list = [];
        Object.entries(layersMap).forEach(([id, g]) => {
            if (!g || !g.eachLayer || isHiddenStaffPlantaLayer(id)) return;
            let first = null;
            g.eachLayer(l => { if (!first && l.feature) first = l; });
            if (first) list.push({ id, title: layerTitle(first, id), visible: map.hasLayer(g) });
        });
        return list;
    }

    function fillLayerSelect() {
        const sel = $('vl-layer');
        if (!sel) return;
        const prev = sel.value;
        sel.innerHTML = extractableLayers().map(x => `<option value="${esc(x.id)}">${x.visible ? '● ' : '○ '}${esc(x.title)}</option>`).join('');
        if (prev && sel.querySelector(`option[value="${prev}"]`)) sel.value = prev;
    }

    function buildVertsPanel(body) {
        body.innerHTML = `
            <p class="tp-hint" style="margin-top:0;">Extraia as coordenadas de todos os vértices de lotes, zonas e demais feições das camadas (● ligada / ○ desligada).</p>
            <div class="tp-sub" style="margin-top:0;">Camada</div>
            <div class="tp-row"><select id="vl-layer" class="tp-input"></select></div>
            <div class="tp-row two">
                <button type="button" class="tp-btn primary" id="vl-all"><i class="fa-solid fa-layer-group"></i> Camada inteira</button>
                <button type="button" class="tp-btn" id="vl-pick"><i class="fa-solid fa-hand-pointer"></i> Clicar numa feição</button>
            </div>
            <label class="tp-check"><input type="checkbox" id="vl-show" checked> Mostrar os vértices no mapa</label>
            <div id="vl-out"></div>
            <div class="tp-row"><button type="button" class="tp-btn danger" id="vl-clear"><i class="fa-solid fa-eraser"></i> Limpar vértices do mapa</button></div>`;
        fillLayerSelect();
        $('vl-all').addEventListener('click', () => {
            const id = $('vl-layer').value;
            const g = layersMap[id];
            if (!g) { toast('Selecione uma camada.', 'err'); return; }
            const rows = [];
            let n = 0;
            g.eachLayer(l => { if (l.feature) { n++; featureVertexRows(l.feature, layerTitle(l, id)).forEach(r => rows.push(r)); } });
            showExtraction(rows, n);
        });
        $('vl-pick').addEventListener('click', () => { if (state.vertPick) stopVertPick(); else startVertPick(); });
        $('vl-clear').addEventListener('click', clearExtraction);
        $('vl-show').addEventListener('change', e => { if (!e.target.checked && state.extractGroup) state.extractGroup.clearLayers(); });
    }

    function startVertPick() {
        const sel = $('vl-layer');
        if (!sel || !sel.value) { toast('Selecione uma camada.', 'err'); return; }
        window.GEO_TOOL_BUSY = true;
        state.vertPick = e => {
            const id = $('vl-layer').value;
            const g = layersMap[id];
            if (!g) return;
            let hit = null;
            g.eachLayer(l => { if (!hit && l.feature && l.getBounds && l.getBounds().contains(e.latlng) && pointInGeom(e.latlng.lat, e.latlng.lng, l.feature.geometry)) hit = l; });
            if (!hit) { toast('Nenhuma feição desta camada neste ponto.', 'err', 2200); return; }
            showExtraction(featureVertexRows(hit.feature, layerTitle(hit, id)), 1);
        };
        map.on('click', state.vertPick);
        map.getContainer().classList.add('pick-cursor');
        const b = $('vl-pick');
        if (b) { b.classList.add('active'); b.innerHTML = '<i class="fa-solid fa-hand-pointer"></i> Clique no mapa... (parar)'; }
    }

    function stopVertPick() {
        if (state.vertPick) map.off('click', state.vertPick);
        state.vertPick = null;
        window.GEO_TOOL_BUSY = !!(state.drawMode || state.pickHandler);
        map.getContainer().classList.remove('pick-cursor');
        const b = $('vl-pick');
        if (b) { b.classList.remove('active'); b.innerHTML = '<i class="fa-solid fa-hand-pointer"></i> Clicar numa feição'; }
    }

    function clearExtraction() {
        if (state.extractGroup) state.extractGroup.clearLayers();
        const out = $('vl-out'); if (out) out.innerHTML = '';
    }

    function showExtraction(rows, nFeat) {
        const out = $('vl-out');
        if (!out) return;
        if (state.extractGroup) state.extractGroup.clearLayers();
        if (!rows.length) { out.innerHTML = '<div class="tp-hint">Nenhum vértice encontrado.</div>'; return; }
        const f = n => n.toFixed(7);
        const CAP = 300;
        let areaInfo = '';
        if (nFeat === 1 && rows.length >= 3 && rows[0].feature) {
            const a = calculateApproxArea(rows[0].feature.geometry);
            const p = calcPerimeter(rows[0].feature.geometry);
            areaInfo = `<div class="co-cad-info" style="margin:6px 0;background:#f0fdf4;border:1.5px solid #16a34a;padding:8px 12px;border-radius:7px;font-size:0.78rem;"><i class="fa-solid fa-calculator" style="color:#16a34a;"></i> <b>Área Total Calibrada (SIRGAS 2000 UTM 22S):</b> <span style="color:#15803d;font-weight:800;font-size:0.85rem;">${fmtArea(a)}</span> &nbsp;·&nbsp; <b>Perímetro:</b> <span style="color:#0f766e;font-weight:700;">${fmtDist(p)}</span></div>`;
        }
        out.innerHTML = `<div class="tp-hint"><b>${rows.length.toLocaleString('pt-BR')}</b> vértice(s) em <b>${nFeat}</b> feição(ões)${rows.length > CAP ? ` — tabela mostra os ${CAP} primeiros; a exportação traz todos` : ''}.</div>
            ${areaInfo}
            <div class="vx-table-wrap"><table class="vx-table"><thead><tr><th>Feição</th><th>Anel</th><th>V</th><th>Latitude</th><th>Longitude</th><th>UTM E (m)</th><th>UTM N (m)</th></tr></thead><tbody>${
                rows.slice(0, CAP).map(r => `<tr><td>${esc(r.nome)}</td><td>${r.anel}</td><td>${r.v}</td><td>${f(r.lat)}</td><td>${f(r.lng)}</td><td><b>${r.e}</b></td><td><b>${r.n}</b></td></tr>`).join('')
            }</tbody></table></div>
            <div class="tp-row three">
                <button type="button" class="tp-btn" id="vl-copy"><i class="fa-regular fa-copy"></i> Copiar</button>
                <button type="button" class="tp-btn" id="vl-csv"><i class="fa-solid fa-file-csv"></i> CSV</button>
                <button type="button" class="tp-btn" id="vl-txt"><i class="fa-solid fa-file-lines"></i> TXT</button>
            </div>`;
        const header = ['Camada', 'Feicao', 'Anel', 'Vertice', 'Latitude', 'Longitude', 'UTM_E_22S', 'UTM_N_22S'];
        const lines = () => rows.map(r => [r.camada, r.nome, r.anel, r.v, f(r.lat), f(r.lng), r.e, r.n]);
        $('vl-copy').addEventListener('click', () => copyText([header.join('\t')].concat(lines().map(x => x.join('\t'))).join('\n')));
        $('vl-csv').addEventListener('click', () => download('vertices_camada.csv', '\ufeff' + [header.join(';')].concat(lines().map(x => x.map(c => `"${String(c).replace(/"/g, '""')}"`).join(';'))).join('\r\n'), 'text/csv;charset=utf-8'));
        $('vl-txt').addEventListener('click', () => download('vertices_camada.txt', [header.join('\t')].concat(lines().map(x => x.join('\t'))).join('\r\n'), 'text/plain;charset=utf-8'));

        if ($('vl-show') && $('vl-show').checked) {
            if (rows.length > 3000) { toast(`Muitos vértices (${rows.length.toLocaleString('pt-BR')}): pontos não exibidos no mapa; tabela e exportação estão completas.`, 'info', 6000); return; }
            if (!state.extractGroup) state.extractGroup = new L.LayerGroup().addTo(map);
            if (!state.extractRenderer) state.extractRenderer = L.canvas({ padding: 0.5 });
            rows.forEach(r => {
                const dd = `${r.lat.toFixed(6)}, ${r.lng.toFixed(6)}`;
                const m = L.circleMarker([r.lat, r.lng], { renderer: state.extractRenderer, radius: 4.5, color: '#7c2d12', weight: 1.5, fillColor: '#fb923c', fillOpacity: 1, bubblingMouseEvents: false });
                m.bindTooltip(`<b>${esc(r.nome)} · ${r.anel}.V${r.v}</b><br>Lat/Lon: ${dd}<br>UTM 22S: E ${r.e} N ${r.n}<br><small>Clique para copiar</small>`, { direction: 'top', offset: [0, -4] });
                m.on('click', () => copyText(dd));
                state.extractGroup.addLayer(m);
            });
        }
    }

    function describeLayer(l) {
        const rows = [];
        if (l._note) rows.push(`<b>${esc(l._note)}</b>`);
        if (l instanceof L.Circle) {
            const r = l.getRadius();
            rows.push(`Raio: ${fmtDist(r)}`, `Área: ${fmtArea(Math.PI * r * r)}`);
        } else if (l instanceof L.Marker) {
            const ll = l.getLatLng(); const u = toUTM22S(ll.lat, ll.lng);
            rows.push(`Lat/Lon: ${ll.lat.toFixed(6)}, ${ll.lng.toFixed(6)}`, `UTM 22S: E ${u.x} N ${u.y}`);
        } else if (l instanceof L.Polygon) {
            const m = l._lotMeta || computePolygonMetrics(l.getLatLngs()[0]);
            rows.push(`<b>Área total:</b> ${fmtArea(m.area)}`, `<b>Perímetro total:</b> ${fmtDist(m.perimeter)}`);
            if (m.sides && m.sides.length) {
                rows.push('<div style="margin-top:4px;border-top:1px solid #e2e8f0;padding-top:4px;"><b>Medidas lineares:</b><br>' +
                    m.sides.map(s => `V${s.from} → V${s.to}: <b>${fmtDist(s.d)}</b>`).join('<br>') + '</div>');
            }
        } else if (l instanceof L.Polyline) {
            const pts = l.getLatLngs(); let d = 0;
            for (let i = 0; i < pts.length - 1; i++) d += pts[i].distanceTo(pts[i + 1]);
            rows.push(`Comprimento: ${fmtDist(d)}`);
        }
        return rows.join('<br>');
    }

    function summaryText(l) {
        if (l instanceof L.Circle) return `Raio ${fmtDist(l.getRadius())} · ${fmtArea(Math.PI * l.getRadius() ** 2)}`;
        if (l instanceof L.Marker) {
            const ll = l.getLatLng();
            return l._isText ? 'Rótulo de texto' : `${ll.lat.toFixed(5)}, ${ll.lng.toFixed(5)}`;
        }
        if (l instanceof L.Polygon) {
            const m = l._lotMeta || computePolygonMetrics(l.getLatLngs()[0]);
            return `${fmtArea(m.area)} · Perím. ${fmtDist(m.perimeter)}`;
        }
        if (l instanceof L.Polyline) {
            const pts = l.getLatLngs(); let d = 0;
            for (let i = 0; i < pts.length - 1; i++) d += pts[i].distanceTo(pts[i + 1]);
            return `Comp. ${fmtDist(d)}`;
        }
        return '';
    }

    function buildDrawPanel(body) {
        body.innerHTML = `
            <div class="tp-sub" style="margin-top:0;">1. Escolha a ferramenta de desenho</div>
            <div class="draw-tools-grid">
                <button type="button" class="draw-tool-btn" data-dmode="line"><i class="fa-solid fa-slash"></i><span>Linha</span></button>
                <button type="button" class="draw-tool-btn" data-dmode="polygon"><i class="fa-solid fa-draw-polygon"></i><span>Polígono</span></button>
                <button type="button" class="draw-tool-btn" data-dmode="rect"><i class="fa-regular fa-square"></i><span>Retângulo</span></button>
                <button type="button" class="draw-tool-btn" data-dmode="circle"><i class="fa-regular fa-circle"></i><span>Círculo</span></button>
                <button type="button" class="draw-tool-btn" data-dmode="marker"><i class="fa-solid fa-location-dot"></i><span>Ponto</span></button>
                <button type="button" class="draw-tool-btn" data-dmode="text"><i class="fa-solid fa-font"></i><span>Texto</span></button>
            </div>

            <div class="tp-sub">2. Estilo e Rótulo (opcional)</div>
            <div class="tp-row">
                <input type="text" id="draw-label-input" class="tp-input" placeholder="Texto ou nome do desenho (ex.: Lote 12, Recuo 5m)...">
            </div>
            <div class="draw-colors" id="draw-colors">
                <span class="draw-color-lbl">Cor:</span>
                <button type="button" class="color-swatch active" data-color="#e63946" style="background:#e63946;" title="Vermelho"></button>
                <button type="button" class="color-swatch" data-color="#00a896" style="background:#00a896;" title="Verde-água"></button>
                <button type="button" class="color-swatch" data-color="#0d3b66" style="background:#0d3b66;" title="Azul"></button>
                <button type="button" class="color-swatch" data-color="#d97706" style="background:#d97706;" title="Laranja"></button>
                <button type="button" class="color-swatch" data-color="#7c3aed" style="background:#7c3aed;" title="Roxo"></button>
                <button type="button" class="color-swatch" data-color="#111827" style="background:#111827;" title="Preto"></button>
            </div>

            <div class="tp-sub">Aderência (Snap Magnético)</div>
            <label class="tp-check"><input type="checkbox" id="snap-on" checked> Ativar aderência automática a vértices e arestas</label>
            <div class="tp-row two">
                <select id="snap-mode" class="tp-input">
                    <option value="both" selected>Vértices e arestas</option>
                    <option value="vertex">Somente vértices</option>
                </select>
                <select id="snap-tol" class="tp-input">
                    <option value="12">Alcance 12 px (Mais fino)</option>
                    <option value="18" selected>Alcance 18 px (Recomendado)</option>
                    <option value="26">Alcance 26 px (Mais forte)</option>
                </select>
            </div>
            <div class="tp-hint">O cursor "gruda" com precisão nos vértices (anel magenta) ou arestas (anel violeta) das camadas ativas e desenhos. Ao desenhar polígonos, clicar ou aproximar do 1º vértice fecha o polígono automaticamente.</div>

            <div id="draw-live-box" class="draw-live-box" style="display:none;">
                <div id="draw-live-hint" class="draw-live-hint">Clique no mapa para iniciar...</div>
                <div id="draw-live-metric" class="draw-live-metric"></div>
                <div class="draw-live-snap-row">
                    <span style="color:var(--text-muted);font-weight:600;"><i class="fa-solid fa-magnet"></i> Aderência:</span>
                    <button type="button" id="draw-snap-toggle" class="draw-snap-pill active" title="Alternar aderência magnética">
                        <i class="fa-solid fa-magnet"></i> <span id="draw-snap-status">Ativa (18px)</span>
                    </button>
                </div>
                <div style="display:flex;gap:4px;margin-top:6px;margin-bottom:0;align-items:center;">
                    <button type="button" class="tp-btn primary" id="draw-btn-finish" style="flex:1;"><i class="fa-solid fa-check"></i> Concluir</button>
                    <button type="button" class="tp-btn" id="draw-btn-undo" title="Desfazer" style="padding:6px 10px;"><i class="fa-solid fa-rotate-left"></i></button>
                    <button type="button" class="tp-btn" id="draw-btn-redo" title="Refazer" style="padding:6px 10px;"><i class="fa-solid fa-rotate-right"></i></button>
                    <button type="button" class="tp-btn danger" id="draw-btn-cancel" style="flex:1;"><i class="fa-solid fa-xmark"></i> Cancelar</button>
                </div>
            </div>

            <div class="tp-sub" style="display:flex;justify-content:space-between;align-items:center;">
                <span>Desenhos no Mapa (<span id="draw-count">0</span>)</span>
                <div style="display:inline-flex;gap:4px;">
                    <button type="button" class="tp-btn" id="draw-global-undo" title="Desfazer" style="padding:2px 8px;font-size:0.75rem;"><i class="fa-solid fa-rotate-left"></i></button>
                    <button type="button" class="tp-btn" id="draw-global-redo" title="Refazer" style="padding:2px 8px;font-size:0.75rem;"><i class="fa-solid fa-rotate-right"></i></button>
                </div>
            </div>
            <div id="draw-items-list" class="draw-items-list">
                <div class="tp-hint">Nenhum desenho adicionado ainda. Selecione uma ferramenta acima e clique no mapa.</div>
            </div>

            <div class="tp-sub">Vértices e Coordenadas</div>
            <label class="tp-check"><input type="checkbox" id="vx-show" checked> Mostrar vértices (passe o mouse para ver as coordenadas)</label>
            <div class="tp-row"><button type="button" class="tp-btn primary" id="vx-gen"><i class="fa-solid fa-table-list"></i> Gerar coordenadas de todos os vértices</button></div>
            <div id="vx-out"></div>

            <div class="tp-sub">Exportar Desenhos</div>
            <div class="tp-row three">
                <button type="button" class="tp-btn" id="ex-geojson"><i class="fa-solid fa-file-code"></i> GeoJSON</button>
                <button type="button" class="tp-btn" id="ex-kml"><i class="fa-solid fa-earth-americas"></i> KML</button>
                <button type="button" class="tp-btn" id="ex-png"><i class="fa-solid fa-image"></i> PNG</button>
            </div>
            <div class="tp-row"><button type="button" class="tp-btn danger" id="ex-clear"><i class="fa-solid fa-trash-can"></i> Apagar todos os desenhos</button></div>`;

        body.querySelectorAll('.draw-tool-btn').forEach(b => {
            b.addEventListener('click', () => {
                const m = b.getAttribute('data-dmode');
                if (state.drawMode === m) stopActiveDraw();
                else startDrawMode(m);
            });
        });

        body.querySelectorAll('.color-swatch').forEach(sw => {
            sw.addEventListener('click', () => {
                body.querySelectorAll('.color-swatch').forEach(s => s.classList.remove('active'));
                sw.classList.add('active');
                state.drawColor = sw.getAttribute('data-color');
            });
        });

        function updateSnapUI() {
            if ($('snap-on')) $('snap-on').checked = state.snapOn;
            const toggle = $('draw-snap-toggle');
            const status = $('draw-snap-status');
            if (toggle) toggle.classList.toggle('active', state.snapOn);
            if (status) status.textContent = state.snapOn ? `Ativa (${state.snapTol}px)` : 'Desativada';
            if (!state.snapOn) {
                state.activeSnap = null;
                showSnapMarker(null);
            }
        }

        $('draw-btn-finish').addEventListener('click', finishActiveDraw);
        $('snap-on').checked = state.snapOn;
        $('snap-mode').value = state.snapMode;
        $('snap-tol').value = String(state.snapTol);
        $('snap-on').addEventListener('change', e => {
            state.snapOn = e.target.checked;
            updateSnapUI();
            toast(state.snapOn ? `Aderência ativada (${state.snapTol}px).` : 'Aderência desativada.', 'info', 1600);
        });
        const snapToggleBtn = $('draw-snap-toggle');
        if (snapToggleBtn) {
            snapToggleBtn.addEventListener('click', () => {
                state.snapOn = !state.snapOn;
                updateSnapUI();
                toast(state.snapOn ? `Aderência ativada (${state.snapTol}px).` : 'Aderência desativada.', 'info', 1600);
            });
        }
        $('snap-mode').addEventListener('change', e => { state.snapMode = e.target.value; });
        $('snap-tol').addEventListener('change', e => {
            state.snapTol = parseInt(e.target.value, 10) || 18;
            updateSnapUI();
        });
        updateSnapUI();
        $('vx-show').checked = state.showVerts;
        $('vx-show').addEventListener('change', e => { state.showVerts = e.target.checked; refreshVertices(); });
        $('vx-gen').addEventListener('click', buildCoordTable);
        if ($('draw-btn-undo')) $('draw-btn-undo').addEventListener('click', undoDrawPoint);
        if ($('draw-btn-redo')) $('draw-btn-redo').addEventListener('click', redoDrawPoint);
        if ($('draw-btn-cancel')) $('draw-btn-cancel').addEventListener('click', stopActiveDraw);
        if ($('draw-global-undo')) $('draw-global-undo').addEventListener('click', undoLastDrawn);
        if ($('draw-global-redo')) $('draw-global-redo').addEventListener('click', redoLastDrawn);

        const need = () => {
            const fc = drawnToGeoJSON();
            if (!fc.features.length) { toast('Crie ao menos 1 desenho no mapa antes de exportar.', 'err'); return null; }
            return fc;
        };
        $('ex-geojson').addEventListener('click', () => { const fc = need(); if (fc) download('desenhos_matinhos.geojson', JSON.stringify(fc, null, 2), 'application/geo+json'); });
        $('ex-kml').addEventListener('click', () => { const fc = need(); if (fc) download('desenhos_matinhos.kml', toKML(fc, 'Desenhos - Geoportal de Matinhos'), 'application/vnd.google-earth.kml+xml'); });
        $('ex-png').addEventListener('click', exportPNG);
        $('ex-clear').addEventListener('click', () => {
            if (state.drawnItems && state.drawnItems.getLayers().length) {
                state.drawnItems.clearLayers();
                state.drawnList = [];
                renderDrawnList();
                toast('Todos os desenhos foram removidos.', 'info');
            }
        });
        renderDrawnList();
    }

    function onDrawPanelOpen() {
        ensureDrawnGroup();
    }

    function startDrawMode(mode) {
        stopActiveDraw();
        ensureDrawnGroup();
        state.drawMode = mode;
        state.drawPts = [];
        window.GEO_TOOL_BUSY = true;
        map.doubleClickZoom.disable();
        map.getContainer().classList.add('pick-cursor');

        document.querySelectorAll('.draw-tool-btn').forEach(b => {
            b.classList.toggle('active', b.getAttribute('data-dmode') === mode);
        });

        const box = $('draw-live-box');
        const hint = $('draw-live-hint');
        const metric = $('draw-live-metric');
        const finishBtn = $('draw-btn-finish');
        const undoBtn = $('draw-btn-undo');
        const redoBtn = $('draw-btn-redo');
        if (box) box.style.display = 'block';
        if (metric) metric.textContent = '';
        state.drawRedoPts = [];

        const hints = {
            line: 'Clique no mapa para adicionar pontos da linha. Clique em "Concluir" (ou duplo-clique) para encerrar.',
            polygon: 'Clique nos vértices do polígono. Clique em "Concluir" (ou duplo-clique) para fechar.',
            rect: 'Clique no 1º canto do retângulo e depois no canto oposto.',
            circle: 'Clique no centro do círculo e depois na borda para definir o raio.',
            marker: 'Clique no ponto desejado do mapa para inserir o marcador.',
            text: 'Digite o texto no campo acima e clique no mapa onde deseja fixar o rótulo.'
        };
        if (hint) hint.textContent = hints[mode] || 'Clique no mapa...';
        if (finishBtn) finishBtn.style.display = (mode === 'line' || mode === 'polygon') ? 'inline-block' : 'none';
        if (undoBtn) undoBtn.style.display = (mode === 'line' || mode === 'polygon') ? 'inline-block' : 'none';
        if (redoBtn) redoBtn.style.display = (mode === 'line' || mode === 'polygon') ? 'inline-block' : 'none';

        map.on('click', onDrawMapClick);
        map.on('mousemove', onDrawMapMove);
        map.on('dblclick', onDrawMapDblClick);
    }

    function stopActiveDraw() {
        map.off('click', onDrawMapClick);
        map.off('mousemove', onDrawMapMove);
        map.off('dblclick', onDrawMapDblClick);
        state.activeSnap = null;
        showSnapMarker(null);
        if (state.drawPreview) { state.drawPreview.remove(); state.drawPreview = null; }
        if (state.drawVerts) state.drawVerts.clearLayers();
        if (state.drawLiveDims) state.drawLiveDims.clearLayers();
        state.drawMode = null;
        state.drawPts = [];
        state.drawRedoPts = [];
        window.GEO_TOOL_BUSY = !!state.pickHandler;
        map.getContainer().classList.remove('pick-cursor');
        setTimeout(() => { if (map && map.doubleClickZoom) map.doubleClickZoom.enable(); }, 150);

        document.querySelectorAll('.draw-tool-btn').forEach(b => b.classList.remove('active'));
        const box = $('draw-live-box');
        if (box) box.style.display = 'none';
    }

    function undoDrawPoint() {
        if (!state.drawPts.length) return;
        const pt = state.drawPts.pop();
        state.drawRedoPts.push(pt);
        redrawVertices();
        updateLivePreview(null);
    }

    function redoDrawPoint() {
        if (!state.drawRedoPts.length) return;
        const pt = state.drawRedoPts.pop();
        state.drawPts.push(pt);
        redrawVertices();
        updateLivePreview(null);
    }

    function redrawVertices() {
        if (!state.drawVerts) return;
        state.drawVerts.clearLayers();
        state.drawPts.forEach((pt, idx) => {
            if (state.drawMode === 'polygon') {
                const pinIcon = L.divIcon({
                    className: 'draw-vpin-wrap',
                    html: `<div class="draw-vpin${idx === 0 ? ' is-start' : ''}" style="background:${state.drawColor};">V${idx + 1}</div>`,
                    iconSize: [24, 24],
                    iconAnchor: [12, 12]
                });
                L.marker(pt, { icon: pinIcon, interactive: false, zIndexOffset: 2500 }).addTo(state.drawVerts);
            } else {
                L.circleMarker(pt, {
                    radius: idx === 0 ? 6 : 4.5,
                    color: '#ffffff',
                    fillColor: state.drawColor,
                    fillOpacity: 1,
                    weight: 2,
                    interactive: false
                }).addTo(state.drawVerts);
            }
        });
    }

    function updateLivePreview(cursorLatLng) {
        if (state.drawPreview) { state.drawPreview.remove(); state.drawPreview = null; }
        if (state.drawLiveDims) state.drawLiveDims.clearLayers();
        const pts = cursorLatLng ? state.drawPts.concat([cursorLatLng]) : state.drawPts.slice();
        const metric = $('draw-live-metric');
        const col = state.drawColor;

        if (state.drawMode === 'line' && pts.length >= 2) {
            state.drawPreview = L.polyline(pts, { color: col, weight: 3, dashArray: '6, 4', interactive: false }).addTo(map);
            let d = 0;
            for (let i = 0; i < pts.length - 1; i++) d += pts[i].distanceTo(pts[i + 1]);
            if (metric) metric.textContent = `Pontos: ${state.drawPts.length} · Comprimento: ${fmtDist(d)}`;
        } else if (state.drawMode === 'polygon' && pts.length >= 2) {
            state.drawPreview = state.drawPts.length === 1 && cursorLatLng
                ? L.polyline([state.drawPts[0], cursorLatLng], { color: col, weight: 2.5, dashArray: '6, 4', interactive: false }).addTo(map)
                : L.polygon(pts, { color: col, weight: 2.5, fillColor: col, fillOpacity: 0.22, dashArray: '6, 4', interactive: false }).addTo(map);

            const refCenter = pts.length >= 3
                ? L.latLng(pts.reduce((s, p) => s + p.lat, 0) / pts.length, pts.reduce((s, p) => s + p.lng, 0) / pts.length)
                : null;

            // 1. Fixa no mapa a medida linear de cada aresta já definida entre vértices clicados (reinicia a cada novo vértice)
            let fixedSum = 0;
            for (let i = 0; i < state.drawPts.length - 1; i++) {
                const a = state.drawPts[i], b = state.drawPts[i + 1];
                const d = a.distanceTo(b);
                fixedSum += d;
                if (state.drawLiveDims && d >= 0.05) {
                    const { ox, oy } = outwardEdgeOffset(a, b, refCenter, 19);
                    const dimIcon = L.divIcon({
                        className: 'draw-dim-wrap',
                        html: `<span class="draw-dim-label" style="border-color:${col};color:${col};transform:translate(calc(-50% + ${ox}px), calc(-50% + ${oy}px));">${fmtDist(d)}</span>`,
                        iconSize: [0, 0]
                    });
                    L.marker([(a.lat + b.lat) / 2, (a.lng + b.lng) / 2], { icon: dimIcon, interactive: false, zIndexOffset: 2400 }).addTo(state.drawLiveDims);
                }
            }

            // 2. Medida linear em tempo real do lado ativo (último vértice inserido -> posição atual do cursor)
            let liveDist = 0;
            if (cursorLatLng && state.drawPts.length >= 1) {
                const lastPt = state.drawPts[state.drawPts.length - 1];
                liveDist = lastPt.distanceTo(cursorLatLng);
                if (state.drawLiveDims && liveDist >= 0.05) {
                    const { ox, oy } = outwardEdgeOffset(lastPt, cursorLatLng, refCenter, 22);
                    const liveIcon = L.divIcon({
                        className: 'draw-dim-wrap',
                        html: `<span class="draw-dim-label is-live" style="border-color:${col};transform:translate(calc(-50% + ${ox}px), calc(-50% + ${oy}px));">${fmtDist(liveDist)}</span>`,
                        iconSize: [0, 0]
                    });
                    L.marker([(lastPt.lat + cursorLatLng.lat) / 2, (lastPt.lng + cursorLatLng.lng) / 2], { icon: liveIcon, interactive: false, zIndexOffset: 2600 }).addTo(state.drawLiveDims);
                }

                // Prévia do lado de fechamento (cursor -> V1) quando já há 2 ou mais vértices fixados
                if (state.drawPts.length >= 2) {
                    const p0 = state.drawPts[0];
                    const closeDist = cursorLatLng.distanceTo(p0);
                    if (state.drawLiveDims && closeDist >= 0.05) {
                        const { ox, oy } = outwardEdgeOffset(cursorLatLng, p0, refCenter, 20);
                        const closeIcon = L.divIcon({
                            className: 'draw-dim-wrap',
                            html: `<span class="draw-dim-label is-closing" style="transform:translate(calc(-50% + ${ox}px), calc(-50% + ${oy}px));">${fmtDist(closeDist)}</span>`,
                            iconSize: [0, 0]
                        });
                        L.marker([(cursorLatLng.lat + p0.lat) / 2, (cursorLatLng.lng + p0.lng) / 2], { icon: closeIcon, interactive: false, zIndexOffset: 2350 }).addTo(state.drawLiveDims);
                    }
                }
            }

            // 3. Painel de métrica em tempo real
            if (metric) {
                if (state.drawPts.length === 1 && cursorLatLng) {
                    metric.textContent = `Lado V1→V2: ${fmtDist(liveDist)}`;
                } else if (pts.length >= 3) {
                    const m = computePolygonMetrics(pts);
                    metric.textContent = cursorLatLng
                        ? `Lado V${state.drawPts.length}→cursor: ${fmtDist(liveDist)} · Perím.: ${fmtDist(m.perimeter)} · Área: ${fmtArea(m.area)}`
                        : `Vértices: ${state.drawPts.length} · Área: ${fmtArea(m.area)} · Perímetro: ${fmtDist(m.perimeter)}`;
                } else {
                    metric.textContent = `Vértices: ${state.drawPts.length} · Lado V1→V2: ${fmtDist(fixedSum)} (clique no 3º vértice)`;
                }
            }
        } else if (state.drawMode === 'rect' && state.drawPts.length === 1 && cursorLatLng) {
            const bounds = L.latLngBounds(state.drawPts[0], cursorLatLng);
            state.drawPreview = L.rectangle(bounds, { color: col, weight: 2.5, fillColor: col, fillOpacity: 0.22, dashArray: '6, 4', interactive: false }).addTo(map);
            const ring = [bounds.getSouthWest(), bounds.getNorthWest(), bounds.getNorthEast(), bounds.getSouthEast()];
            const area = calculateApproxArea({ type: 'Polygon', coordinates: [ring.map(p => [p.lng, p.lat]).concat([[ring[0].lng, ring[0].lat]])] });
            if (metric) metric.textContent = `Área: ${fmtArea(area)}`;
        } else if (state.drawMode === 'circle' && state.drawPts.length === 1 && cursorLatLng) {
            const r = state.drawPts[0].distanceTo(cursorLatLng);
            state.drawPreview = L.circle(state.drawPts[0], { radius: r, color: col, weight: 2.5, fillColor: col, fillOpacity: 0.22, dashArray: '6, 4', interactive: false }).addTo(map);
            if (metric) metric.textContent = `Raio: ${fmtDist(r)} · Área: ${fmtArea(Math.PI * r * r)}`;
        }
    }

    function registerDrawnLayer(layer, defaultTypeLabel) {
        ensureDrawnGroup();
        const labelInput = $('draw-label-input');
        const userNote = labelInput ? labelInput.value.trim() : '';
        const id = state.drawSeq++;
        layer._drawId = id;
        layer._typeLabel = defaultTypeLabel;
        layer._note = userNote || `${defaultTypeLabel} #${id}`;
        layer._color = state.drawColor;

        const isPoly = layer instanceof L.Polygon;
        if (isPoly && layer.getLatLngs) {
            layer._lotMeta = computePolygonMetrics(layer.getLatLngs()[0]);
        }
        if (userNote && !layer._isText && !isPoly) {
            layer.bindTooltip(esc(userNote), { permanent: true, direction: 'top', className: 'draw-note' });
        }
        layer.bindPopup(() => describeLayer(layer));
        state.drawnItems.addLayer(layer);
        state.drawnList.push(layer);
        state.drawnRedoStack = [];
        if (labelInput && !layer._isText) labelInput.value = '';
        renderDrawnList();
        toast(`${defaultTypeLabel} adicionado ao mapa!`, 'ok', 2200);
    }

    function undoLastDrawn() {
        if (state.drawMode && (state.drawMode === 'line' || state.drawMode === 'polygon')) {
            undoDrawPoint();
            return;
        }
        if (!state.drawnList.length) return;
        const last = state.drawnList.pop();
        state.drawnItems.removeLayer(last);
        state.drawnRedoStack.push(last);
        renderDrawnList();
    }

    function redoLastDrawn() {
        if (state.drawMode && (state.drawMode === 'line' || state.drawMode === 'polygon')) {
            redoDrawPoint();
            return;
        }
        if (!state.drawnRedoStack.length) return;
        const restored = state.drawnRedoStack.pop();
        state.drawnItems.addLayer(restored);
        state.drawnList.push(restored);
        renderDrawnList();
    }

    function onDrawMapClick(e) {
        if (!state.drawMode) return;
        const snapCandidate = state.snapOn ? (state.activeSnap || findSnap(e.latlng)) : null;
        const ll = snapCandidate ? snapCandidate.ll : e.latlng;
        const col = state.drawColor;

        if (state.drawMode === 'marker') {
            const m = L.marker(ll);
            registerDrawnLayer(m, 'Ponto');
            m.openPopup();
            stopActiveDraw();
            return;
        }

        if (state.drawMode === 'text') {
            const inp = $('draw-label-input');
            const txt = (inp && inp.value.trim()) ? inp.value.trim() : 'Anotação #' + state.drawSeq;
            const icon = L.divIcon({
                className: 'map-text-annotation',
                html: `<div class="map-text-box" style="border-color:${col};color:${col};">${esc(txt)}</div>`,
                iconSize: null
            });
            const m = L.marker(ll, { icon });
            m._isText = true;
            registerDrawnLayer(m, 'Texto');
            if (inp) inp.value = '';
            stopActiveDraw();
            return;
        }

        if (state.drawMode === 'rect') {
            state.drawPts.push(ll);
            redrawVertices();
            if (state.drawPts.length >= 2) {
                const bounds = L.latLngBounds(state.drawPts[0], state.drawPts[1]);
                const rect = L.rectangle(bounds, { color: col, weight: 3, fillColor: col, fillOpacity: 0.25 });
                registerDrawnLayer(rect, 'Retângulo');
                stopActiveDraw();
            }
            return;
        }

        if (state.drawMode === 'circle') {
            state.drawPts.push(ll);
            redrawVertices();
            if (state.drawPts.length >= 2) {
                const r = Math.max(1, state.drawPts[0].distanceTo(state.drawPts[1]));
                const cir = L.circle(state.drawPts[0], { radius: r, color: col, weight: 3, fillColor: col, fillOpacity: 0.25 });
                registerDrawnLayer(cir, 'Círculo');
                stopActiveDraw();
            }
            return;
        }

        // 'line' ou 'polygon'
        if (state.drawMode === 'polygon' && state.drawPts.length >= 3) {
            const p0 = state.drawPts[0];
            const p0Point = map.latLngToContainerPoint(p0);
            const clickPoint = map.latLngToContainerPoint(ll);
            const rawClickPoint = map.latLngToContainerPoint(e.latlng);
            const tol = Math.max(state.snapTol || 18, 18);
            if (clickPoint.distanceTo(p0Point) <= 1 || rawClickPoint.distanceTo(p0Point) <= (tol + 5) || (snapCandidate && snapCandidate.isStartPoint)) {
                finishActiveDraw();
                return;
            }
        }

        // Se clicou muito próximo do último ponto (ex: segundo clique de um duplo clique), ignora duplicata
        if (state.drawPts.length > 0) {
            const last = state.drawPts[state.drawPts.length - 1];
            if (map.latLngToContainerPoint(last).distanceTo(map.latLngToContainerPoint(ll)) < 5) {
                return;
            }
        }
        state.drawPts.push(ll);
        state.drawRedoPts = [];
        redrawVertices();
        updateLivePreview(null);
    }

    function onDrawMapMove(e) {
        if (!state.drawMode) return;
        state.lastCursorContainerPt = e.containerPoint;
        const t = state.snapOn ? findSnap(e.latlng) : null;
        state.activeSnap = t;
        showSnapMarker(t);
        if (!state.drawPts.length) return;
        updateLivePreview(t ? t.ll : e.latlng);
    }

    function onDrawMapDblClick(e) {
        if (!state.drawMode) return;
        L.DomEvent.stopPropagation(e);
        if (state.drawMode === 'line' || state.drawMode === 'polygon') {
            finishActiveDraw();
        }
    }

    function finishActiveDraw() {
        const col = state.drawColor;
        if (state.drawMode === 'line') {
            if (state.drawPts.length < 2) { toast('Clique em pelo menos 2 pontos no mapa para criar a linha.', 'err'); return; }
            const poly = L.polyline(state.drawPts, { color: col, weight: 3.5 });
            registerDrawnLayer(poly, 'Linha');
            stopActiveDraw();
        } else if (state.drawMode === 'polygon') {
            if (state.drawPts.length < 3) { toast('Clique em pelo menos 3 vértices no mapa para fechar o polígono.', 'err'); return; }
            const pg = L.polygon(state.drawPts, { color: col, weight: 3, fillColor: col, fillOpacity: 0.25 });
            registerDrawnLayer(pg, 'Polígono');
            stopActiveDraw();
        }
    }

    function renderDrawnList() {
        refreshVertices();
        refreshDrawnDecorations();
        const countEl = $('draw-count');
        const listEl = $('draw-items-list');
        if (countEl) countEl.textContent = String(state.drawnList.length);
        if (!listEl) return;
        if (!state.drawnList.length) {
            listEl.innerHTML = `<div class="tp-hint">Nenhum desenho adicionado ainda. Selecione uma ferramenta acima e clique no mapa.</div>`;
            return;
        }
        listEl.innerHTML = '';
        state.drawnList.forEach(l => {
            const row = document.createElement('div');
            row.className = 'draw-item-row';
            row.innerHTML = `
                <div class="draw-item-info">
                    <b><span class="draw-dot" style="background:${esc(l._color || '#e63946')}"></span>${esc(l._note || l._typeLabel)}</b>
                    <small>${esc(summaryText(l))}</small>
                </div>
                <div class="draw-item-actions">
                    <button type="button" class="mini-act" title="Centralizar no mapa"><i class="fa-solid fa-magnifying-glass"></i></button>
                    <button type="button" class="mini-act del" title="Excluir este desenho"><i class="fa-solid fa-trash-can"></i></button>
                </div>`;
            const [btnZoom, btnDel] = row.querySelectorAll('button');
            btnZoom.addEventListener('click', () => {
                if (l.getBounds) map.fitBounds(l.getBounds(), { padding: [60, 60], maxZoom: 18 });
                else if (l.getLatLng) map.flyTo(l.getLatLng(), 18);
                if (l.openPopup) l.openPopup();
            });
            btnDel.addEventListener('click', () => {
                state.drawnItems.removeLayer(l);
                state.drawnList = state.drawnList.filter(x => x !== l);
                renderDrawnList();
            });
            listEl.appendChild(row);
        });
    }

    function drawnToGeoJSON() {
        const fc = { type: 'FeatureCollection', features: [] };
        if (!state.drawnItems) return fc;
        state.drawnItems.eachLayer(l => {
            const f = l.toGeoJSON();
            f.properties = Object.assign({}, f.properties, {
                nome: l._note || '',
                tipo: l._typeLabel || '',
                cor: l._color || '#e63946',
                medida: summaryText(l)
            });
            if (l instanceof L.Circle) f.properties.raio_m = l.getRadius();
            fc.features.push(f);
        });
        return fc;
    }

    const xml = s => String(s ?? '').replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
    const kmlCoords = arr => arr.map(c => `${c[0]},${c[1]},0`).join(' ');
    function geomKML(g) {
        switch (g.type) {
            case 'Point': return `<Point><coordinates>${g.coordinates[0]},${g.coordinates[1]},0</coordinates></Point>`;
            case 'LineString': return `<LineString><tessellate>1</tessellate><coordinates>${kmlCoords(g.coordinates)}</coordinates></LineString>`;
            case 'Polygon': return `<Polygon>${g.coordinates.map((r, i) => `<${i ? 'inner' : 'outer'}BoundaryIs><LinearRing><coordinates>${kmlCoords(r)}</coordinates></LinearRing></${i ? 'inner' : 'outer'}BoundaryIs>`).join('')}</Polygon>`;
            default: return '';
        }
    }
    function toKML(fc, name) {
        const pm = fc.features.map((f, i) => `<Placemark><name>${xml(f.properties.nome || 'Desenho ' + (i + 1))}</name><description>${xml(f.properties.medida || '')}</description>${geomKML(f.geometry)}</Placemark>`).join('');
        return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${xml(name)}</name>${pm}</Document></kml>`;
    }

    async function exportPNG() {
        if (!window.map) return;
        toast('Gerando imagem PNG de alta nitidez...', 'info', 1800);
        try {
            map.stop();
            await waitForMapTilesSettled(500);
            const mapEl = map.getContainer();
            const rect = mapEl.getBoundingClientRect();
            const w = Math.max(1, Math.round(rect.width));
            const h = Math.max(1, Math.round(rect.height));
            const scale = 2;
            const bmpMap = await preloadUncleanTileBitmaps(rect);
            const canvas = document.createElement('canvas');
            canvas.width = w * scale;
            canvas.height = h * scale;
            const ctx = canvas.getContext('2d');
            ctx.scale(scale, scale);
            renderMapAreaToCanvas(ctx, rect, w, h, bmpMap, !!state.showLotDims || (state.drawnList || []).some(l => l instanceof L.Polygon));
            canvas.toBlob(b => {
                if (!b) { toast('Falha ao codificar imagem PNG.', 'err'); return; }
                const a = document.createElement('a');
                a.href = URL.createObjectURL(b);
                a.download = `mapa_matinhos_${new Date().toISOString().slice(0, 10)}.png`;
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(a.href), 3000);
                toast('PNG exportado com sucesso!', 'ok', 3500);
            }, 'image/png');
        } catch (err) {
            console.error('Erro ao exportar PNG:', err);
            toast('Não foi possível gerar o PNG.', 'err', 4000);
        }
    }

    /* ---------- LAYOUT DE IMPRESSÃO INTERATIVO (CROQUI COM ENQUADRAMENTO MÓVEL E COMPOSITOR 1:1) ---------- */
    function collectCroquiLots() {
        const list = [];
        (state.savedCoordLots || []).forEach(it => {
            if (!it || !it.visible) return;
            list.push({
                type: it.type || 'lot',
                name: it.name || (it.type === 'point' ? `Vértice P${it.seq}` : `Lote #${it.seq}`),
                color: it.color || '#10b981',
                coords: it.coords || [],
                pts: it.pts || [],
                area: it.area || 0,
                perimeter: it.perimeter || 0,
                sides: it.sides || [],
                centroid: it.centroid || null
            });
        });
        if (state.lastLocatedLot && state.coordLotGroup && state.coordLotGroup.getLayers().length) {
            const d = state.lastLocatedLot;
            list.push({
                type: 'lot',
                name: d.customName || 'Lote Localizado',
                color: '#0284c7',
                coords: d.coords || [],
                pts: d.pts || [],
                area: d.area || 0,
                perimeter: d.perimeter || 0,
                sides: d.sides || [],
                centroid: d.centroid || null
            });
        } else if (state.lastLocatedPoint && state.coordLotGroup && state.coordLotGroup.getLayers().length) {
            const pt = state.lastLocatedPoint;
            list.push({
                type: 'point',
                name: 'Ponto Localizado',
                color: '#0284c7',
                coords: [{ v: 1, e: pt.e, n: pt.n, lat: pt.lat, lng: pt.lng, ll: pt.ll }],
                pts: [pt.ll],
                area: 0,
                perimeter: 0,
                sides: []
            });
        }
        // Polígonos desenhados diretamente no mapa (Desenhar no Mapa -> Polígono / Retângulo)
        (state.drawnList || []).forEach(l => {
            if (!(l instanceof L.Polygon) || !l.getLatLngs) return;
            const ring = l.getLatLngs()[0] || [];
            if (ring.length < 3) return;
            const m = l._lotMeta || computePolygonMetrics(ring);
            l._lotMeta = m;
            list.push({
                type: 'lot',
                name: l._note || l._typeLabel || 'Lote Desenhado',
                color: l._color || '#e63946',
                coords: m.coords || [],
                pts: m.pts || [],
                area: m.area || 0,
                perimeter: m.perimeter || 0,
                sides: m.sides || [],
                centroid: m.centroid || null
            });
        });
        return list;
    }

    function fitAllCroquiFeatures(notify) {
        if (!window.map) return false;
        const bounds = L.latLngBounds([]);
        collectCroquiLots().forEach(it => {
            (it.pts || []).forEach(ll => { if (ll) bounds.extend(ll); });
        });
        (state.drawnList || []).forEach(l => {
            if (l.getBounds) {
                try { const b = l.getBounds(); if (b && b.isValid()) bounds.extend(b); } catch (_) {}
            } else if (l.getLatLng) {
                bounds.extend(l.getLatLng());
            }
        });
        if (state.extractGroup && state.extractGroup.getLayers) {
            const ls = state.extractGroup.getLayers();
            if (ls.length && ls.length <= 800) {
                ls.forEach(l => { if (l.getLatLng) bounds.extend(l.getLatLng()); });
            }
        }
        if (!bounds.isValid()) {
            if (notify) toast('Nenhuma matrícula, lote ou desenho ativo para enquadrar.', 'info', 2200);
            return false;
        }
        const showMini = !$('pr-show-minimap') || $('pr-show-minimap').checked;
        const showLeg = !$('pr-legend') || $('pr-legend').checked;
        const showVT = !$('pr-show-vtable') || $('pr-show-vtable').checked;
        const leftPad = (state.printPreview && (showLeg || showVT)) ? 265 : 70;
        const rightPad = (state.printPreview && showMini) ? 195 : 70;
        map.fitBounds(bounds, {
            paddingTopLeft: state.printPreview ? [leftPad, 75] : [60, 60],
            paddingBottomRight: state.printPreview ? [rightPad, 80] : [60, 60],
            maxZoom: 20,
            animate: false
        });
        const c = map.getCenter();
        state.printLock = { center: L.latLng(c.lat, c.lng), zoom: map.getZoom() };
        updateLivePrintMetrics();
        if (notify) toast('Matrículas e desenhos enquadrados no croqui!', 'ok', 1800);
        return true;
    }

    function buildPrintPanel(body) {
        body.innerHTML = `
            <div class="pr-guide-banner">
                <i class="fa-solid fa-arrows-up-down-left-right"></i>
                <div>
                    <b>Enquadramento Interativo 1:1:</b><br>
                    Arraste o mapa na folha ao lado para ajustar. Polígonos, vértices, cotas e ortofoto são salvos sem qualquer deslocamento.
                </div>
            </div>
            <div class="tp-sub" style="margin-top:4px;"><i class="fa-solid fa-heading"></i> 1. Identificação do Croqui</div>
            <div class="tp-row"><input type="text" id="pr-title" class="tp-input" value="Geoportal de Matinhos" placeholder="Título do croqui / mapa"></div>
            <div class="tp-row"><input type="text" id="pr-sub" class="tp-input" placeholder="Subtítulo, matrícula(s), inscrição ou observação"></div>

            <div class="tp-sub"><i class="fa-solid fa-file-lines"></i> 2. Formato da Folha</div>
            <div class="tp-row two">
                <select id="pr-paper" class="tp-input" title="Tamanho do papel">
                    <option value="A4">Folha A4</option>
                    <option value="A3">Folha A3</option>
                </select>
                <select id="pr-orient" class="tp-input" title="Orientação da folha">
                    <option value="landscape">Paisagem (Horizontal)</option>
                    <option value="portrait">Retrato (Vertical)</option>
                </select>
            </div>

            <div class="tp-sub"><i class="fa-solid fa-up-down-left-right"></i> 3. Mover e Ajustar Imagem no Croqui</div>
            <div class="pr-nav-box">
                <div class="pr-pan-grid">
                    <span></span>
                    <button type="button" class="pr-nav-btn" data-pan="0,-90" title="Mover imagem para cima (Norte)"><i class="fa-solid fa-arrow-up"></i></button>
                    <span></span>
                    <button type="button" class="pr-nav-btn" data-pan="-90,0" title="Mover imagem para a esquerda (Oeste)"><i class="fa-solid fa-arrow-left"></i></button>
                    <button type="button" class="pr-nav-btn pr-nav-center" id="pr-btn-recenter" title="Manter centro atual"><i class="fa-solid fa-crosshairs"></i></button>
                    <button type="button" class="pr-nav-btn" data-pan="90,0" title="Mover imagem para a direita (Leste)"><i class="fa-solid fa-arrow-right"></i></button>
                    <span></span>
                    <button type="button" class="pr-nav-btn" data-pan="0,90" title="Mover imagem para baixo (Sul)"><i class="fa-solid fa-arrow-down"></i></button>
                    <span></span>
                </div>
                <div class="pr-zoom-col">
                    <button type="button" class="tp-btn" id="pr-zoom-in"><i class="fa-solid fa-magnifying-glass-plus"></i> Aproximar (+)</button>
                    <button type="button" class="tp-btn" id="pr-zoom-out"><i class="fa-solid fa-magnifying-glass-minus"></i> Afastar (−)</button>
                    <div class="pr-live-metrics">
                        <span>Escala: <b id="pr-scale-live">1:5.000</b></span>
                        <span id="pr-coord-live">Centro UTM</span>
                    </div>
                </div>
            </div>
            <div class="tp-row" style="margin-top:-2px;margin-bottom:6px;">
                <button type="button" class="tp-btn" id="pr-fit-lots" title="Centralizar e enquadrar automaticamente todas as matrículas/lotes e desenhos no croqui">
                    <i class="fa-solid fa-expand"></i> Enquadrar Matrículas / Desenhos
                </button>
            </div>

            <div class="tp-sub"><i class="fa-solid fa-list"></i> 4. Elementos Cartográficos do Croqui</div>
            <div class="tp-row two" style="align-items:center;">
                <label class="tp-check" style="margin:0;"><input type="checkbox" id="pr-legend" checked> Exibir legenda</label>
                <select id="pr-legend-pos" class="tp-input" title="Posição da legenda no croqui">
                    <option value="bl">Canto Inf. Esquerdo</option>
                    <option value="br">Canto Inf. Direito</option>
                    <option value="tl">Canto Sup. Esquerdo</option>
                </select>
            </div>
            <label class="tp-check"><input type="checkbox" id="pr-show-dims" ${state.showLotDims ? 'checked' : ''}> Exibir medidas dos lados dos lotes (m)</label>
            <label class="tp-check"><input type="checkbox" id="pr-show-vtable" checked> Incluir quadro técnico de áreas / vértices</label>
            <label class="tp-check"><input type="checkbox" id="pr-show-minimap" checked> Exibir mini-mapa de localização</label>

            <div class="tp-row" style="margin-top:10px; display:flex; flex-direction:column; gap:6px;">
                <button type="button" class="tp-btn primary" id="pr-go" style="padding:10px;font-size:0.84rem;">
                    <i class="fa-solid fa-print"></i> Imprimir / Salvar como PDF
                </button>
                <button type="button" class="tp-btn" id="pr-dl-img" style="padding:8px;font-size:0.78rem;background:#00796b;color:#fff;border:none;" title="Baixar imagem direta em PNG de alta resolução">
                    <i class="fa-solid fa-file-image"></i> Baixar Imagem do Croqui (PNG)
                </button>
            </div>
            <p class="tp-hint">O croqui salvo em PDF ou PNG preserva com precisão absoluta a posição dos vértices, polígonos das matrículas, camadas ativas e ortofoto.</p>`;

        $('pr-go').addEventListener('click', doPrint);
        $('pr-dl-img') && $('pr-dl-img').addEventListener('click', downloadCroquiImage);
        $('pr-fit-lots').addEventListener('click', () => {
            fitAllCroquiFeatures(true);
            refreshPrintFrameContent();
        });
        $('pr-title').addEventListener('input', refreshPrintFrameContent);
        $('pr-sub').addEventListener('input', refreshPrintFrameContent);
        $('pr-legend').addEventListener('change', refreshPrintFrameContent);
        $('pr-legend-pos').addEventListener('change', refreshPrintFrameContent);
        $('pr-show-dims').addEventListener('change', e => {
            state.showLotDims = e.target.checked;
            syncLotDimsUI();
            refreshPrintFrameContent();
        });
        $('pr-show-vtable').addEventListener('change', refreshPrintFrameContent);
        $('pr-show-minimap').addEventListener('change', refreshPrintFrameContent);
        $('pr-paper').addEventListener('change', () => {
            updatePrintSheetGeometry(true);
            refreshPrintFrameContent();
        });
        $('pr-orient').addEventListener('change', () => {
            updatePrintSheetGeometry(true);
            refreshPrintFrameContent();
        });

        body.querySelectorAll('[data-pan]').forEach(btn => {
            btn.addEventListener('click', () => {
                const [dx, dy] = btn.getAttribute('data-pan').split(',').map(Number);
                map.panBy([dx, dy], { animate: true, duration: 0.25 });
            });
        });
        $('pr-zoom-in').addEventListener('click', () => map.zoomIn());
        $('pr-zoom-out').addEventListener('click', () => map.zoomOut());
        $('pr-btn-recenter').addEventListener('click', () => {
            toast('Centro do croqui fixado na posição atual!', 'ok', 1600);
            updateLivePrintMetrics();
        });
    }

    function getMetersPerPixel() {
        if (!window.map) return 1;
        const c = map.getCenter();
        const z = map.getZoom();
        return (156543.03392 * Math.cos(c.lat * Math.PI / 180)) / Math.pow(2, z);
    }

    function getApproxScale() {
        if (!window.map) return '1:5.000';
        const mPerPx = getMetersPerPixel();
        const rawScale = mPerPx * 3779.527559;
        const nice = rawScale < 1000
            ? Math.max(50, Math.round(rawScale / 25) * 25)
            : Math.round(rawScale / 50) * 50;
        return '1:' + nice.toLocaleString('pt-BR');
    }

    function getGraphicScaleSpec() {
        const mPerPx = getMetersPerPixel();
        const steps = [2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
        let step = 50;
        for (let i = 0; i < steps.length; i++) {
            const px = (steps[i] * 2) / mPerPx;
            step = steps[i];
            if (px >= 75) break;
        }
        const segPx = Math.round(step / mPerPx);
        const totalM = step * 2;
        const unitLabel = totalM >= 1000 ? `${(totalM / 1000).toLocaleString('pt-BR')} km` : `${totalM} m`;
        const midLabel = totalM >= 1000 ? `${(step / 1000).toLocaleString('pt-BR')}` : `${step}`;
        return { step, segPx, totalPx: segPx * 2, midLabel, unitLabel };
    }

    function legendEntries() {
        const items = [];
        // 1. Matrículas / lotes / pontos localizados
        collectCroquiLots().forEach(it => {
            if (it.type === 'point') {
                const c = it.coords[0];
                items.push({
                    color: it.color,
                    border: '#ffffff',
                    isPin: true,
                    label: c ? `${it.name} (E ${c.e.toFixed(1)}, N ${c.n.toFixed(1)})` : it.name
                });
            } else {
                items.push({
                    color: it.color,
                    border: it.color,
                    label: `${it.name} — ${fmtArea(it.area)}`
                });
            }
        });

        // 2. Desenhos criados pelo usuário (polígonos já incluídos no item 1 acima)
        (state.drawnList || []).forEach(l => {
            if (l instanceof L.Polygon) return;
            items.push({
                color: l._color || '#e63946',
                border: l._color || '#e63946',
                label: `${l._note || l._typeLabel}${summaryText(l) ? ' (' + summaryText(l) + ')' : ''}`
            });
        });

        // 3. Vértices extraídos
        if (state.extractGroup && map && map.hasLayer(state.extractGroup) && state.extractGroup.getLayers().length) {
            items.push({ color: '#fb923c', border: '#7c2d12', label: 'Vértices Extraídos da Camada' });
        }

        // 4. Camadas temáticas ativas
        Object.entries(layersMap).forEach(([id, g]) => {
            if (!g || !map.hasLayer(g)) return;
            let def = null;
            if (g.eachLayer) g.eachLayer(l => { if (!def && l.layerDef) def = l.layerDef; });
            if (id === 'zoneamento_corrigido') {
                if (typeof currentZoneFilter !== 'undefined' && currentZoneFilter !== 'ALL' && ZONE_CONFIG[currentZoneFilter]) {
                    const z = ZONE_CONFIG[currentZoneFilter];
                    items.push({ color: z.color, label: z.label });
                } else {
                    items.push({ color: 'linear-gradient(90deg,#72075e,#ff7d00,#f4d306,#437600)', label: 'Zoneamento Urbano (Zonas Ativas)' });
                }
            } else if (id === 'loteamento_por_bairro') {
                items.push({ color: '#f59e0b', border: '#d97706', label: (def && def.title) || 'Loteamentos por Bairro' });
            } else if (def && def.categories) {
                def.categories.filter(c => c.value !== null).forEach(c => {
                    items.push({ color: c.color, label: `${def.title}: ${c.label}`, border: '#475569', dashArray: c.dashArray || null });
                });
            } else if (def) {
                items.push({ color: def.fillColor || def.color || '#888', label: def.title, border: def.color });
            }
        });
        return items;
    }

    function buildLotsTableBoxHTML(lots, posClass) {
        if (!lots || !lots.length) return '';
        const totalVerts = lots.reduce((acc, it) => acc + (it.coords ? it.coords.length : 0), 0);
        const showCoords = totalVerts > 0 && totalVerts <= 12;
        const summaryRows = lots.map(it => {
            if (it.type === 'point') {
                const c = it.coords[0];
                return `<div class="pf-lot-sum-row"><i class="pf-lot-dot" style="background:${esc(it.color)};"></i><b>${esc(it.name)}:</b> E ${c.e.toFixed(2)} · N ${c.n.toFixed(2)}</div>`;
            }
            return `<div class="pf-lot-sum-row"><i class="pf-lot-dot" style="background:${esc(it.color)};"></i><b>${esc(it.name)}:</b> Área <b>${fmtArea(it.area)}</b> · Perím. <b>${fmtDist(it.perimeter)}</b></div>`;
        }).join('');

        let coordTable = '';
        if (showCoords) {
            const trs = [];
            lots.forEach(it => {
                (it.coords || []).forEach((c, i) => {
                    const tag = it.type === 'point' ? `P${c.v}` : `V${c.v}`;
                    const sideTxt = (it.type === 'lot' && it.sides && it.sides[i]) ? fmtDist(it.sides[i].d) : '—';
                    const prefix = lots.length > 1 ? `<span style="color:${esc(it.color)};font-weight:800;">●</span> ` : '';
                    trs.push(`<tr><td>${prefix}<b>${esc(tag)}</b></td><td>${c.e.toFixed(2)}</td><td>${c.n.toFixed(2)}</td><td>${esc(sideTxt)}</td></tr>`);
                });
            });
            coordTable = `<table class="pf-vtable"><thead><tr><th>Vért.</th><th>Este E (m)</th><th>Norte N (m)</th><th>Lado</th></tr></thead><tbody>${trs.join('')}</tbody></table>`;
        }

        return `<div class="pf-lots-box ${posClass}">
            <div class="pf-lots-box-title">Quadro Técnico — SIRGAS 2000 / UTM 22S</div>
            ${summaryRows}
            ${coordTable}
        </div>`;
    }

    function ensurePrintFrame() {
        let fr = $('print-frame');
        if (!fr) {
            fr = document.createElement('div');
            fr.id = 'print-frame';
            const wrap = document.querySelector('.main-wrapper') || document.body;
            wrap.appendChild(fr);
        }
        return fr;
    }

    function updateLivePrintMetrics() {
        if (!window.map) return;
        if (!state.isAdjustingSheet && !state.isPrintingNow) {
            const c = map.getCenter();
            const z = map.getZoom();
            state.printLock = { center: L.latLng(c.lat, c.lng), zoom: z };
        }
        const lockC = (state.printLock && state.printLock.center) ? state.printLock.center : map.getCenter();
        const scaleTxt = getApproxScale();
        const u = toUTM22S(lockC.lat, lockC.lng);

        const elScale = $('pf-live-scale');
        if (elScale) elScale.textContent = scaleTxt;
        const elPanelScale = $('pr-scale-live');
        if (elPanelScale) elPanelScale.textContent = scaleTxt;

        const elCoordPanel = $('pr-coord-live');
        if (elCoordPanel) elCoordPanel.textContent = `E ${u.x} · N ${u.y}`;

        const elFootCoords = $('pf-live-coords');
        if (elFootCoords) {
            elFootCoords.textContent = `Centro do Croqui: UTM 22S E ${u.x} m, N ${u.y} m (${lockC.lat.toFixed(5)}°, ${lockC.lng.toFixed(5)}°)`;
        }

        const sbWrap = $('pf-scalebar-wrap');
        if (sbWrap) {
            const gs = getGraphicScaleSpec();
            sbWrap.innerHTML = buildGraphicScaleHTML(gs);
        }
        updatePrintMiniMap();
    }

    function buildGraphicScaleHTML(gs) {
        return `<div class="pf-scalebar-labels" style="width:${gs.totalPx}px;"><span>0</span><span>${esc(gs.midLabel)}</span><span>${esc(gs.unitLabel)}</span></div>
            <div class="pf-scalebar-bar" style="width:${gs.totalPx}px;"><i style="width:${gs.segPx}px;background:#0d3b66;"></i><i style="width:${gs.segPx}px;background:#ffffff;"></i></div>`;
    }

    function refreshPrintFrameContent() {
        const fr = ensurePrintFrame();
        if ($('pr-show-dims')) $('pr-show-dims').checked = !!state.showLotDims;
        const title = ($('pr-title') && $('pr-title').value.trim()) ? $('pr-title').value.trim() : 'Geoportal de Matinhos';
        const sub = ($('pr-sub') && $('pr-sub').value.trim()) ? $('pr-sub').value.trim() : 'Croqui de Localização e Consulta Territorial';
        const showLeg = $('pr-legend') ? $('pr-legend').checked : true;
        const legPos = $('pr-legend-pos') ? $('pr-legend-pos').value : 'bl';
        const showVTable = $('pr-show-vtable') ? $('pr-show-vtable').checked : true;
        const showMini = $('pr-show-minimap') ? $('pr-show-minimap').checked : true;
        const entries = legendEntries();
        const legendHtml = (showLeg && entries.length)
            ? `<div class="pf-legend pf-leg-${esc(legPos)}${!showMini && legPos === 'br' ? ' pf-leg-br-low' : ''}"><b>Legenda</b>${entries.slice(0, 14).map(i => `<div><span style="background:${i.color};${i.border ? 'border:1px solid ' + i.border : ''}"></span>${esc(i.label)}</div>`).join('')}</div>`
            : '';
        const lots = collectCroquiLots();
        const tablePosClass = (showLeg && entries.length && legPos === 'tl') ? 'pf-lots-bl' : 'pf-lots-tl';
        const vtableHtml = (showVTable && lots.length) ? buildLotsTableBoxHTML(lots, tablePosClass) : '';
        const gs = getGraphicScaleSpec();
        const who = GeoAuth.isStaff() ? `Servidor: ${esc(GeoAuth.email())} (Uso Interno)` : 'Consulta Pública';
        const scaleTxt = getApproxScale();
        const c = map ? map.getCenter() : { lat: -25.8175, lng: -48.536 };
        const u = toUTM22S(c.lat, c.lng);

        fr.innerHTML = `
            <div class="pf-head">
                <div class="pf-head-left">
                    <div class="pf-title">${esc(title)}</div>
                    <div class="pf-sub">${esc(sub)}</div>
                </div>
                <div class="pf-head-right">
                    <div class="pf-meta">
                        <div class="pf-org">Prefeitura Municipal de Matinhos</div>
                        <div class="pf-sec">Secretaria Municipal de Urbanismo e Planejamento Urbano</div>
                        <div class="pf-meta-line">${new Date().toLocaleDateString('pt-BR')} &bull; ${who} &bull; Escala aprox. <b id="pf-live-scale">${esc(scaleTxt)}</b></div>
                    </div>
                    <div class="pf-logo-card">
                        <img src="img/logo-urbanismo.png" alt="Secretaria Municipal de Urbanismo e Planejamento Urbano" class="pf-logo-img">
                    </div>
                </div>
            </div>
            <div class="pf-map-frame">
                <div class="pf-screen-banner">
                    <i class="fa-solid fa-hand-pointer"></i>
                    <span><b>Enquadramento Interativo:</b> Arraste o mapa e use o zoom para posicionar o croqui</span>
                </div>
                <div class="pf-north" title="Norte Geográfico">
                    <span>N</span>
                    <i class="fa-solid fa-location-arrow" style="transform: rotate(-45deg);"></i>
                </div>
                <div class="pf-center-cross" title="Centro do Croqui"></div>
                ${vtableHtml}
                ${legendHtml}
                <div class="pf-scalebar" id="pf-scalebar-wrap">${buildGraphicScaleHTML(gs)}</div>
                ${showMini ? `<div class="pf-minimap">
                    <div class="pf-minimap-title">Localização no Município</div>
                    <div id="pf-minimap-map" class="pf-minimap-map"></div>
                    <div id="pf-minimap-cap" class="pf-minimap-cap"></div>
                </div>` : ''}
            </div>
            <div class="pf-foot">
                <span>SIRGAS 2000 &bull; <b id="pf-live-coords">Centro do Croqui: UTM 22S E ${u.x} m, N ${u.y} m (${c.lat.toFixed(5)}°, ${c.lng.toFixed(5)}°)</b></span>
                <span>Geoportal Oficial de Matinhos &bull; Documento informativo</span>
            </div>`;
        if (showMini) buildPrintMiniMap();
        else if (state.printMini) { try { state.printMini.remove(); } catch (_) {} state.printMini = null; }
    }

    /* Mini mapa de referência (canto inferior direito do croqui) */
    function buildPrintMiniMap() {
        if (state.printMini) { try { state.printMini.remove(); } catch (e) { /* ignore */ } }
        state.printMini = null; state.printMiniRect = null; state.printMiniDot = null;
        state.printMiniTiles = null; state.printMiniBairros = [];
        const el = $('pf-minimap-map');
        if (!el || !window.L || !window.map) return;
        const mm = L.map(el, {
            zoomControl: false, attributionControl: false, dragging: false, scrollWheelZoom: false,
            doubleClickZoom: false, boxZoom: false, keyboard: false, touchZoom: false, zoomSnap: 0.25
        });
        state.printMini = mm;
        state.printMiniTiles = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, crossOrigin: 'anonymous' }).addTo(mm);

        const grp = L.featureGroup().addTo(mm);
        const bg = layersMap && layersMap['limite_bairros_ipm'];
        if (bg && bg.eachLayer) {
            bg.eachLayer(l => {
                if (!l.feature || !l.feature.geometry) return;
                const gl = L.geoJSON(l.feature, { style: { color: '#0d3b66', weight: 1, fillColor: '#e63946', fillOpacity: 0 }, interactive: false }).addTo(grp);
                state.printMiniBairros.push({ layer: gl, feature: l.feature });
            });
        }
        if (grp.getLayers().length) mm.fitBounds(grp.getBounds(), { animate: false, padding: [2, 2] });
        else mm.setView([-25.8175, -48.536], 11, { animate: false });

        state.printMiniRect = L.rectangle(map.getBounds(), { color: '#e63946', weight: 2, fillOpacity: 0.2, interactive: false }).addTo(mm);
        state.printMiniDot = L.circleMarker(map.getCenter(), { radius: 4, color: '#ffffff', weight: 1.5, fillColor: '#e63946', fillOpacity: 1, interactive: false }).addTo(mm);
        setTimeout(() => { if (state.printMini === mm) { mm.invalidateSize({ animate: false }); updatePrintMiniMap(); } }, 60);
        updatePrintMiniMap();
    }

    function updatePrintMiniMap() {
        const mm = state.printMini;
        if (!mm || !window.map) return;
        const c = (state.printLock && state.printLock.center) ? state.printLock.center : map.getCenter();
        if (state.printMiniRect) state.printMiniRect.setBounds(map.getBounds());
        if (state.printMiniDot) state.printMiniDot.setLatLng(c);
        const fitZ = mm.getBoundsZoom(map.getBounds().pad(1.2), false);
        mm.setView(c, Math.max(12, Math.min(15, fitZ)), { animate: false });
        let nome = '';
        (state.printMiniBairros || []).forEach(b => {
            const inside = pointInGeom(c.lat, c.lng, b.feature.geometry);
            if (inside && !nome) nome = (b.feature.properties && b.feature.properties.Layer) || '';
            b.layer.setStyle({ weight: inside ? 2 : 1, fillOpacity: inside ? 0.25 : 0 });
        });
        const cap = $('pf-minimap-cap');
        if (cap) cap.textContent = nome ? 'Bairro: ' + nome : 'Matinhos - PR';
    }

    function getPaperDimsMM() {
        const paper = ($('pr-paper') && $('pr-paper').value) || 'A4';
        const orient = ($('pr-orient') && $('pr-orient').value) || 'landscape';
        if (paper === 'A3') {
            return orient === 'landscape'
                ? { w: 404, h: 281, head: 22, foot: 7, paper, orient }
                : { w: 281, h: 404, head: 22, foot: 7, paper, orient };
        }
        return orient === 'landscape'
            ? { w: 281, h: 194, head: 21, foot: 6, paper, orient }
            : { w: 194, h: 281, head: 21, foot: 6, paper, orient };
    }

    function updatePrintSheetGeometry(preserveCenter) {
        if (!state.printPreview || !window.map) return;
        const prevCenter = (preserveCenter && state.printLock && state.printLock.center) ? state.printLock.center : map.getCenter();
        const prevZoom = (preserveCenter && state.printLock && state.printLock.zoom != null) ? state.printLock.zoom : map.getZoom();

        const wrap = document.querySelector('.main-wrapper');
        const wrapW = wrap ? wrap.clientWidth : window.innerWidth;
        const wrapH = wrap ? wrap.clientHeight : (window.innerHeight - 86);

        const rightReserved = (state.panel === 'print' && window.innerWidth > 900) ? 555 : 200;
        const availW = Math.max(300, wrapW - rightReserved - 28);
        const availH = Math.max(240, wrapH - 28);

        const dims = getPaperDimsMM();
        const sheetRatio = dims.w / dims.h;

        let sheetW = availW;
        let sheetH = sheetW / sheetRatio;
        if (sheetH > availH) {
            sheetH = availH;
            sheetW = sheetH * sheetRatio;
        }

        const sheetLeft = Math.max(12, Math.round((availW - sheetW) / 2) + 12);
        const sheetTop = Math.max(10, Math.round((wrapH - sheetH) / 2));
        const headH = Math.max(54, Math.min(72, Math.round(sheetH * (dims.head / dims.h))));
        const footH = Math.max(22, Math.min(30, Math.round(sheetH * (dims.foot / dims.h))));

        const root = document.documentElement;
        root.style.setProperty('--ps-left', sheetLeft + 'px');
        root.style.setProperty('--ps-top', sheetTop + 'px');
        root.style.setProperty('--ps-w', Math.round(sheetW) + 'px');
        root.style.setProperty('--ps-h', Math.round(sheetH) + 'px');
        root.style.setProperty('--ps-head-h', headH + 'px');
        root.style.setProperty('--ps-foot-h', footH + 'px');
        root.style.setProperty('--pr-w', dims.w + 'mm');
        root.style.setProperty('--pr-h', dims.h + 'mm');
        root.style.setProperty('--pr-head-h', dims.head + 'mm');
        root.style.setProperty('--pr-foot-h', dims.foot + 'mm');

        state.isAdjustingSheet = true;
        map.invalidateSize({ animate: false });
        if (map._resetView) {
            map._resetView(prevCenter, prevZoom);
        } else {
            map.setView(prevCenter, prevZoom, { animate: false, reset: true });
        }
        state.isAdjustingSheet = false;
        updateLivePrintMetrics();
    }

    function onPrintPanelOpen() {
        const sb = $('sidebar');
        if (sb && !sb.classList.contains('collapsed')) {
            sb.classList.add('collapsed');
        }
        const c = map.getCenter();
        const z = map.getZoom();
        state.printLock = { center: L.latLng(c.lat, c.lng), zoom: z };
        state.printPreview = true;
        state.isAdjustingSheet = true;
        document.body.classList.add('print-preview-mode');
        if ($('pr-show-dims')) $('pr-show-dims').checked = !!state.showLotDims;

        const lots = collectCroquiLots();
        if (lots.length && $('pr-sub') && !$('pr-sub').value.trim()) {
            $('pr-sub').value = lots.map(l => l.name).join(' · ');
        }

        refreshPrintFrameContent();
        updatePrintSheetGeometry(true);
        state.isAdjustingSheet = false;

        map.on('move zoomend', updateLivePrintMetrics);
        if (!state._printResizeHandler) {
            state._printResizeHandler = () => {
                if (state.printPreview && !document.body.classList.contains('print-layout')) {
                    updatePrintSheetGeometry(true);
                }
            };
            window.addEventListener('resize', state._printResizeHandler);
        }
        if (!state._beforePrintHandler) {
            state._beforePrintHandler = () => {
                if (state.printPreview && !state.isPrintingNow) {
                    try {
                        const canvas = renderFullCroquiCanvasSync(2.4, null);
                        if (canvas) mountPrintRasterDataUrl(canvas.toDataURL('image/png'));
                    } catch (_) {}
                }
            };
            window.addEventListener('beforeprint', state._beforePrintHandler);
        }
    }

    function onPrintPanelClose() {
        if (state.isPrintingNow) return;
        const c = (state.printLock && state.printLock.center) ? L.latLng(state.printLock.center.lat, state.printLock.center.lng) : map.getCenter();
        const z = (state.printLock && state.printLock.zoom != null) ? state.printLock.zoom : map.getZoom();
        state.printPreview = false;
        state.isAdjustingSheet = true;
        document.body.classList.remove('print-preview-mode', 'print-raster-ready');
        map.off('move zoomend', updateLivePrintMetrics);
        const fr = $('print-frame');
        if (fr) fr.remove();
        const rs = $('print-raster-sheet');
        if (rs) rs.remove();
        setTimeout(() => {
            if (window.map) {
                map.invalidateSize({ animate: false });
                if (map._resetView) map._resetView(c, z);
                else map.setView(c, z, { animate: false, reset: true });
            }
            state.isAdjustingSheet = false;
        }, 50);
    }

    /* ---------- COMPOSITOR CARTOGRÁFICO DIRETO EM CANVAS (ZERO DESLOCAMENTO EM PNG E PDF) ---------- */
    function parseDashArray(da) {
        if (!da) return [];
        if (Array.isArray(da)) return da.map(Number).filter(n => n > 0);
        return String(da).split(/[\s,]+/).map(Number).filter(n => n > 0);
    }

    function isLatLngLike(p) {
        return !!(p && typeof p.lat === 'number' && typeof p.lng === 'number');
    }

    function extractPolygonPolys(latlngs) {
        if (!Array.isArray(latlngs) || !latlngs.length) return [];
        if (isLatLngLike(latlngs[0])) return [[latlngs]];
        if (Array.isArray(latlngs[0]) && isLatLngLike(latlngs[0][0])) return [latlngs];
        if (Array.isArray(latlngs[0]) && Array.isArray(latlngs[0][0])) return latlngs;
        return [];
    }

    function extractPolylineParts(latlngs) {
        if (!Array.isArray(latlngs) || !latlngs.length) return [];
        if (isLatLngLike(latlngs[0])) return [latlngs];
        const out = [];
        latlngs.forEach(sub => {
            if (Array.isArray(sub) && sub.length) {
                if (isLatLngLike(sub[0])) out.push(sub);
                else extractPolylineParts(sub).forEach(r => out.push(r));
            }
        });
        return out;
    }

    function roundRectPath(ctx, x, y, w, h, r) {
        const rr = Math.max(0, Math.min(r, w / 2, h / 2));
        ctx.beginPath();
        ctx.moveTo(x + rr, y);
        ctx.arcTo(x + w, y, x + w, y + h, rr);
        ctx.arcTo(x + w, y + h, x, y + h, rr);
        ctx.arcTo(x, y + h, x, y, rr);
        ctx.arcTo(x, y, x + w, y, rr);
        ctx.closePath();
    }

    function waitForMapTilesSettled(maxWaitMs = 700) {
        return new Promise(resolve => {
            const mapEl = map && map.getContainer ? map.getContainer() : null;
            if (!mapEl) { resolve(); return; }
            const start = performance.now();
            const check = () => {
                const imgs = Array.from(mapEl.querySelectorAll('.leaflet-tile-pane img.leaflet-tile'));
                const pending = imgs.some(img => !img.complete);
                if (!pending || (performance.now() - start) >= maxWaitMs) {
                    requestAnimationFrame(() => resolve());
                } else {
                    setTimeout(check, 60);
                }
            };
            check();
        });
    }

    async function preloadUncleanTileBitmaps(mapRect) {
        const bmpMap = new Map();
        const mapEl = map && map.getContainer ? map.getContainer() : null;
        if (!mapEl || typeof createImageBitmap !== 'function') return bmpMap;
        const imgs = Array.from(mapEl.querySelectorAll('.leaflet-tile-pane img.leaflet-tile'));
        const jobs = [];
        imgs.forEach(img => {
            if (!img.src || img.crossOrigin) return;
            const tr = img.getBoundingClientRect();
            if (tr.right < mapRect.left || tr.left > mapRect.right || tr.bottom < mapRect.top || tr.top > mapRect.bottom) return;
            if (!bmpMap.has(img.src)) {
                bmpMap.set(img.src, null);
                jobs.push(
                    fetch(img.src, { mode: 'cors' })
                        .then(r => (r.ok ? r.blob() : null))
                        .then(b => (b ? createImageBitmap(b) : null))
                        .then(bmp => { if (bmp) bmpMap.set(img.src, bmp); })
                        .catch(() => {})
                );
            }
        });
        if (jobs.length) await Promise.allSettled(jobs);
        return bmpMap;
    }

    function walkLeafletGroup(group, cb) {
        if (!group) return;
        if (typeof group.eachLayer === 'function') {
            group.eachLayer(sub => {
                if (sub && typeof sub.eachLayer === 'function' && !(sub instanceof L.Path)) {
                    walkLeafletGroup(sub, cb);
                } else if (sub) {
                    cb(sub);
                }
            });
        } else {
            cb(group);
        }
    }

    function drawLeafletVectorLayerOnCanvas(ctx, l) {
        if (!l || !window.map) return;
        const opts = l.options || {};

        if (l instanceof L.Polygon) {
            const polys = extractPolygonPolys(l.getLatLngs());
            if (!polys.length) return;
            ctx.save();
            ctx.beginPath();
            polys.forEach(rings => {
                rings.forEach(ring => {
                    if (!ring || ring.length < 2) return;
                    ring.forEach((ll, idx) => {
                        const pt = map.latLngToContainerPoint(ll);
                        if (idx === 0) ctx.moveTo(pt.x, pt.y);
                        else ctx.lineTo(pt.x, pt.y);
                    });
                    ctx.closePath();
                });
            });
            const hasFill = opts.fill !== false && (opts.fillOpacity == null || opts.fillOpacity > 0);
            if (hasFill) {
                ctx.fillStyle = opts.fillColor || opts.color || '#3388ff';
                ctx.globalAlpha = opts.fillOpacity != null ? opts.fillOpacity : 0.25;
                ctx.fill('evenodd');
            }
            const hasStroke = opts.stroke !== false && (opts.weight == null || opts.weight > 0) && (opts.opacity == null || opts.opacity > 0);
            if (hasStroke) {
                ctx.strokeStyle = opts.color || '#3388ff';
                ctx.lineWidth = opts.weight != null ? opts.weight : 2;
                ctx.globalAlpha = opts.opacity != null ? opts.opacity : 1;
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';
                ctx.setLineDash(parseDashArray(opts.dashArray));
                ctx.stroke();
            }
            ctx.restore();
            return;
        }

        if (l instanceof L.Polyline) {
            const parts = extractPolylineParts(l.getLatLngs());
            if (!parts.length) return;
            if (opts.stroke === false || opts.weight === 0 || opts.opacity === 0) return;
            ctx.save();
            ctx.beginPath();
            parts.forEach(part => {
                if (!part || part.length < 2) return;
                part.forEach((ll, idx) => {
                    const pt = map.latLngToContainerPoint(ll);
                    if (idx === 0) ctx.moveTo(pt.x, pt.y);
                    else ctx.lineTo(pt.x, pt.y);
                });
            });
            ctx.strokeStyle = opts.color || '#3388ff';
            ctx.lineWidth = opts.weight != null ? opts.weight : 2.5;
            ctx.globalAlpha = opts.opacity != null ? opts.opacity : 1;
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            ctx.setLineDash(parseDashArray(opts.dashArray));
            ctx.stroke();
            ctx.restore();
            return;
        }

        if (typeof l._mRadius === 'number' && l.getLatLng) {
            const centerLL = l.getLatLng();
            const cp = map.latLngToContainerPoint(centerLL);
            const dLon = l._mRadius / (111320 * Math.cos(centerLL.lat * Math.PI / 180));
            const ep = map.latLngToContainerPoint(L.latLng(centerLL.lat, centerLL.lng + dLon));
            const rPx = Math.max(1.5, Math.hypot(ep.x - cp.x, ep.y - cp.y));
            ctx.save();
            ctx.beginPath();
            ctx.arc(cp.x, cp.y, rPx, 0, Math.PI * 2);
            if (opts.fill !== false) {
                ctx.fillStyle = opts.fillColor || opts.color || '#3388ff';
                ctx.globalAlpha = opts.fillOpacity != null ? opts.fillOpacity : 0.25;
                ctx.fill();
            }
            if (opts.stroke !== false && (opts.weight == null || opts.weight > 0)) {
                ctx.strokeStyle = opts.color || '#3388ff';
                ctx.lineWidth = opts.weight != null ? opts.weight : 2;
                ctx.globalAlpha = opts.opacity != null ? opts.opacity : 1;
                ctx.setLineDash(parseDashArray(opts.dashArray));
                ctx.stroke();
            }
            ctx.restore();
            return;
        }

        if (l instanceof L.CircleMarker && l.getLatLng) {
            const cp = map.latLngToContainerPoint(l.getLatLng());
            const rPx = opts.radius != null ? opts.radius : 5;
            ctx.save();
            ctx.beginPath();
            ctx.arc(cp.x, cp.y, rPx, 0, Math.PI * 2);
            if (opts.fill !== false) {
                ctx.fillStyle = opts.fillColor || opts.color || '#22c55e';
                ctx.globalAlpha = opts.fillOpacity != null ? opts.fillOpacity : 0.9;
                ctx.fill();
            }
            if (opts.stroke !== false && (opts.weight == null || opts.weight > 0)) {
                ctx.strokeStyle = opts.color || '#111827';
                ctx.lineWidth = opts.weight != null ? opts.weight : 1.5;
                ctx.globalAlpha = opts.opacity != null ? opts.opacity : 1;
                ctx.stroke();
            }
            ctx.restore();
        }
    }

    function drawTeardropPin(ctx, x, y, color, labelTxt) {
        ctx.save();
        ctx.shadowColor = 'rgba(15, 23, 42, 0.42)';
        ctx.shadowBlur = 5;
        ctx.shadowOffsetY = 2;
        ctx.fillStyle = color || '#0284c7';
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(x, y - 14, 9, Math.PI * 0.82, Math.PI * 0.18, false);
        ctx.lineTo(x, y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.shadowColor = 'transparent';
        ctx.fillStyle = '#ffffff';
        if (labelTxt) {
            ctx.font = '800 8px "Segoe UI", Arial, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(labelTxt, x, y - 14);
        } else {
            ctx.beginPath();
            ctx.arc(x, y - 14, 3.2, 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.restore();
    }

    function drawTextPill(ctx, x, y, text, borderColor, textColor, bgAlpha, fontSpec) {
        ctx.save();
        ctx.font = fontSpec || '800 10.5px "Segoe UI", Arial, sans-serif';
        const padX = 6, h = 18;
        const w = Math.ceil(ctx.measureText(text).width) + padX * 2;
        const rx = Math.round(x - w / 2);
        const ry = Math.round(y - h / 2);
        ctx.shadowColor = 'rgba(15, 23, 42, 0.25)';
        ctx.shadowBlur = 4;
        ctx.shadowOffsetY = 1;
        roundRectPath(ctx, rx, ry, w, h, 4.5);
        ctx.fillStyle = `rgba(255, 255, 255, ${bgAlpha != null ? bgAlpha : 0.95})`;
        ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.strokeStyle = borderColor || '#0284c7';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.fillStyle = textColor || borderColor || '#0f172a';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, x, y + 0.5);
        ctx.restore();
    }

    function renderMapAreaToCanvas(ctx, mapRect, mapW, mapH, bmpMap, showDims, reservedBoxes) {
        ctx.save();
        ctx.fillStyle = '#e2e8f0';
        ctx.fillRect(0, 0, mapW, mapH);

        // 1. Tiles dos mapas base (respeitando zIndex, opacidade e recorte de ortofoto)
        const mapEl = map.getContainer();
        const tileLayers = Array.from(mapEl.querySelectorAll('.leaflet-tile-pane > .leaflet-layer'))
            .sort((a, b) => (parseInt(a.style.zIndex || '0', 10) || 0) - (parseInt(b.style.zIndex || '0', 10) || 0));

        tileLayers.forEach(layerEl => {
            const layerAlpha = parseFloat(layerEl.style.opacity || '1');
            if (layerAlpha <= 0) return;
            const tiles = layerEl.querySelectorAll('.leaflet-tile');
            tiles.forEach(tile => {
                const tr = tile.getBoundingClientRect();
                const tx = tr.left - mapRect.left;
                const ty = tr.top - mapRect.top;
                const tw = tr.width;
                const th = tr.height;
                if (tw <= 0 || th <= 0 || tx + tw < 0 || ty + th < 0 || tx > mapW || ty > mapH) return;
                const tileAlpha = parseFloat(tile.style.opacity || '1');
                const alpha = Math.max(0, Math.min(1, layerAlpha * (isNaN(tileAlpha) ? 1 : tileAlpha)));
                if (alpha <= 0) return;
                ctx.save();
                ctx.globalAlpha = alpha;
                try {
                    if (tile.tagName === 'CANVAS' && tile.width > 0 && tile.height > 0) {
                        ctx.drawImage(tile, tx, ty, tw, th);
                    } else if (tile.tagName === 'IMG') {
                        const cleanBmp = bmpMap && tile.src ? bmpMap.get(tile.src) : null;
                        if (cleanBmp) {
                            ctx.drawImage(cleanBmp, tx, ty, tw, th);
                        } else if (tile.complete && tile.naturalWidth > 0) {
                            ctx.drawImage(tile, tx, ty, tw, th);
                        }
                    }
                } catch (_) { /* tile sem CORS ignorado com segurança */ }
                ctx.restore();
            });
        });

        // 2. Contorno escuro (casing) das vias revisadas
        state.restrictedCasingLayers.forEach(cl => {
            if (cl && map.hasLayer(cl)) walkLeafletGroup(cl, l => drawLeafletVectorLayerOnCanvas(ctx, l));
        });

        // 3. Camadas temáticas e viárias ativas (exceto preservação, que fica no topo)
        Object.entries(layersMap).forEach(([id, g]) => {
            if (id === 'area_de_preservacao' || !g || !map.hasLayer(g)) return;
            walkLeafletGroup(g, l => drawLeafletVectorLayerOnCanvas(ctx, l));
        });

        // 4. Camada de preservação / drenagem (preservacaoPane)
        if (layersMap['area_de_preservacao'] && map.hasLayer(layersMap['area_de_preservacao'])) {
            walkLeafletGroup(layersMap['area_de_preservacao'], l => drawLeafletVectorLayerOnCanvas(ctx, l));
        }

        // 5. Medições ativas, vértices extraídos e desenhos do usuário
        if (window.measureLayerGroup && map.hasLayer(window.measureLayerGroup)) {
            walkLeafletGroup(window.measureLayerGroup, l => drawLeafletVectorLayerOnCanvas(ctx, l));
        }
        if (state.extractGroup && map.hasLayer(state.extractGroup)) {
            walkLeafletGroup(state.extractGroup, l => drawLeafletVectorLayerOnCanvas(ctx, l));
        }
        if (state.drawnItems && map.hasLayer(state.drawnItems)) {
            walkLeafletGroup(state.drawnItems, l => {
                if (l instanceof L.Polygon && l._lotMeta) return;
                drawLeafletVectorLayerOnCanvas(ctx, l);
            });
        }
        if (state.showVerts && state.vertexGroup && map.hasLayer(state.vertexGroup)) {
            walkLeafletGroup(state.vertexGroup, l => {
                if (l._isDrawnPolyVertex) return;
                drawLeafletVectorLayerOnCanvas(ctx, l);
            });
        }

        // 6. Rótulos viários e numeração de lotes (rotacionados exatamente como na tela)
        const r02LblGroups = [];
        state.restrictedActive.forEach(id => {
            const def = state.restrictedDefsById.get(id);
            if (def && def.type === 'label' && layersMap[id]) r02LblGroups.push(layersMap[id]);
        });
        [window.viarioLabelGroup, window.plantaLabelGroup, ...r02LblGroups].forEach(lblGrp => {
            if (!lblGrp || !map.hasLayer(lblGrp)) return;
            lblGrp.eachLayer(mk => {
                if (!mk || !mk.getLatLng) return;
                const pt = map.latLngToContainerPoint(mk.getLatLng());
                if (pt.x < -80 || pt.y < -80 || pt.x > mapW + 80 || pt.y > mapH + 80) return;
                const meta = mk._labelMeta;
                let text = meta ? meta.text : '';
                let angle = meta ? (meta.angle || 0) : 0;
                let yOff = meta ? (meta.yOffset || 0) : 0;
                let fSize = meta ? (meta.fontSize || 11) : 11;
                if (!text && mk.options && mk.options.icon && mk.options.icon.options && mk.options.icon.options.html) {
                    const tmp = document.createElement('div');
                    tmp.innerHTML = mk.options.icon.options.html;
                    text = (tmp.textContent || '').trim();
                }
                if (!text) return;
                ctx.save();
                ctx.translate(pt.x, pt.y);
                if (angle) ctx.rotate(angle * Math.PI / 180);
                ctx.translate(0, yOff);
                ctx.font = `800 ${fSize}px "Segoe UI", Arial, sans-serif`;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.lineJoin = 'round';
                ctx.strokeStyle = (meta && meta.strokeColor) ? meta.strokeColor : 'rgba(15, 23, 42, 0.9)';
                ctx.lineWidth = 3.2;
                ctx.strokeText(text, 0, 0);
                ctx.fillStyle = (meta && meta.fillColor) ? meta.fillColor : '#ffffff';
                ctx.fillText(text, 0, 0);
                ctx.restore();
            });
        });

        // 7. Marcadores, anotações de texto e notas permanentes da ferramenta Desenhar
        (state.drawnList || []).forEach(l => {
            if (l instanceof L.Marker && l.getLatLng) {
                const pt = map.latLngToContainerPoint(l.getLatLng());
                if (l._isText) {
                    const txt = l._note || 'Texto';
                    drawTextPill(ctx, pt.x, pt.y, txt, l._color || '#e63946', l._color || '#e63946', 0.95, '700 11.5px "Segoe UI", Arial, sans-serif');
                } else {
                    drawTeardropPin(ctx, pt.x, pt.y, l._color || '#0284c7', '');
                }
            } else if (l.getTooltip && l.getTooltip() && l.getBounds) {
                const tt = l.getTooltip();
                if (tt && tt.options && tt.options.permanent) {
                    const tmp = document.createElement('div');
                    tmp.innerHTML = tt.getContent() || '';
                    const txt = (tmp.textContent || '').trim();
                    if (txt) {
                        const cpt = map.latLngToContainerPoint(l.getBounds().getCenter());
                        drawTextPill(ctx, cpt.x, cpt.y - 14, txt, '#f59e0b', '#1e293b', 0.95, '700 10.5px "Segoe UI", Arial, sans-serif');
                    }
                }
            }
        });

        // 8. Matrículas / Lotes Salvos e Lote Ativo (Polígonos com Halo + Medidas + Rótulos + Vértices V1..Vn 0.00px)
        const croquiLots = collectCroquiLots();

        // 8a. Polígonos das matrículas
        croquiLots.forEach(it => {
            if (it.type !== 'lot' || !it.pts || it.pts.length < 3) return;
            const sPts = it.pts.map(ll => map.latLngToContainerPoint(ll));
            ctx.save();
            ctx.beginPath();
            sPts.forEach((p, idx) => { if (idx === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y); });
            ctx.closePath();
            ctx.fillStyle = it.color;
            ctx.globalAlpha = 0.25;
            ctx.fill();
            // Halo externo branco para contraste máximo sobre ortofoto
            ctx.globalAlpha = 0.88;
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 5.5;
            ctx.lineJoin = 'round';
            ctx.stroke();
            // Traço principal na cor da matrícula
            ctx.globalAlpha = 1;
            ctx.strokeStyle = it.color;
            ctx.lineWidth = 3.2;
            ctx.stroke();
            ctx.restore();
        });

        // 8b–8d. Medidas lineares, Rótulos com linha-guia anticolisão e Vértices (incluindo vértices compartilhados entre matrículas vizinhas!)
        const occupiedBoxes = Array.isArray(reservedBoxes) ? reservedBoxes.map(b => ({ ...b })) : [];
        const boxOverlaps = b => occupiedBoxes.some(o => !(b.x2 < o.x1 || b.x1 > o.x2 || b.y2 < o.y1 || b.y1 > o.y2));
        const measurePillBox = (x, y, text, fontSpec) => {
            ctx.save();
            ctx.font = fontSpec;
            const w = Math.ceil(ctx.measureText(text).width) + 14;
            ctx.restore();
            return { x1: x - w / 2 - 3, y1: y - 11, x2: x + w / 2 + 3, y2: y + 11, w, h: 18 };
        };

        // Agrupar vértices por posição na tela (detecta vértices de divisa compartilhados por 2+ matrículas)
        const vertexClusters = [];
        croquiLots.forEach((it, lotIdx) => {
            (it.coords || []).forEach(c => {
                if (!c || !c.ll) return;
                const pt = map.latLngToContainerPoint(c.ll);
                const isSinglePt = (it.type === 'point' && it.name === 'Ponto Localizado');
                if (isSinglePt) {
                    vertexClusters.push({ x: pt.x, y: pt.y, singlePt: { it, c }, items: [] });
                    occupiedBoxes.push({ x1: pt.x - 16, y1: pt.y - 26, x2: pt.x + 16, y2: pt.y + 22 });
                    return;
                }
                const tag = it.type === 'point' ? `P${c.v}` : `V${c.v}`;
                let cl = vertexClusters.find(k => !k.singlePt && Math.hypot(k.x - pt.x, k.y - pt.y) <= 6);
                if (!cl) {
                    cl = { x: pt.x, y: pt.y, singlePt: null, items: [] };
                    vertexClusters.push(cl);
                }
                cl.items.push({ tag, color: it.color || '#0284c7', lotIdx });
            });
        });

        // Reservar caixas dos pinos de vértices antes de posicionar cotas e nomes de matrículas
        vertexClusters.forEach(cl => {
            if (cl.singlePt) return;
            const halfW = cl.items.length > 1 ? (cl.items.length * 12 + 4) : 14;
            occupiedBoxes.push({ x1: cl.x - halfW, y1: cl.y - 14, x2: cl.x + halfW, y2: cl.y + 14 });
        });

        // 8b. Medidas lineares nos lados (deslocadas perpendicularmente para fora e evitando duplicar divisa comum)
        if (showDims) {
            const drawnSharedEdges = [];
            croquiLots.forEach(it => {
                if (it.type !== 'lot' || !it.coords || it.coords.length < 3) return;
                const nV = it.coords.length;
                const sPts = it.coords.map(c => map.latLngToContainerPoint(c.ll));
                const cx = sPts.reduce((s, p) => s + p.x, 0) / nV;
                const cy = sPts.reduce((s, p) => s + p.y, 0) / nV;
                for (let i = 0; i < nV; i++) {
                    const next = (i + 1) % nV;
                    const p1 = sPts[i], p2 = sPts[next];
                    const segPx = Math.hypot(p2.x - p1.x, p2.y - p1.y);
                    if (segPx < 20) continue;
                    const midX = (p1.x + p2.x) / 2;
                    const midY = (p1.y + p2.y) / 2;
                    // Se for aresta de divisa compartilhada entre 2 lotes, evita desenhar duas cotas idênticas sobrepostas
                    const isDupEdge = drawnSharedEdges.some(e => Math.hypot(e.x - midX, e.y - midY) < 6);
                    if (isDupEdge) continue;
                    drawnSharedEdges.push({ x: midX, y: midY });

                    // Normal unitária apontando para fora do polígono
                    const edx = p2.x - p1.x, edy = p2.y - p1.y;
                    let nx = -edy / segPx, ny = edx / segPx;
                    if (nx * (midX - cx) + ny * (midY - cy) < 0) { nx = -nx; ny = -ny; }

                    const dVal = (it.sides && it.sides[i]) ? it.sides[i].d : it.coords[i].ll.distanceTo(it.coords[next].ll);
                    const dimTxt = fmtDist(dVal);
                    const fontSpec = '800 9.5px "Segoe UI", Arial, sans-serif';
                    const baseOff = segPx < 85 ? 20 : 14;
                    let chosenX = midX + nx * baseOff;
                    let chosenY = midY + ny * baseOff;
                    let placed = false;
                    for (const off of [baseOff, baseOff + 8, baseOff + 16, baseOff + 24, -baseOff, 0]) {
                        const tx = midX + nx * off;
                        const ty = midY + ny * off;
                        const box = measurePillBox(tx, ty, dimTxt, fontSpec);
                        if (!boxOverlaps(box)) {
                            chosenX = tx; chosenY = ty;
                            occupiedBoxes.push(box);
                            placed = true;
                            break;
                        }
                    }
                    if (!placed) occupiedBoxes.push(measurePillBox(chosenX, chosenY, dimTxt, fontSpec));
                    drawTextPill(ctx, chosenX, chosenY, dimTxt, it.color, it.color, 0.95, fontSpec);
                }
            });
        }

        // 8c. Rótulos identificadores das matrículas/lotes (com chamada por linha-guia automática quando o lote é estreito na tela)
        const allLotPts = [];
        croquiLots.forEach(it => {
            if (it.type === 'lot' && it.coords) it.coords.forEach(c => allLotPts.push(map.latLngToContainerPoint(c.ll)));
        });
        const clusterCx = allLotPts.length ? allLotPts.reduce((s, p) => s + p.x, 0) / allLotPts.length : mapW / 2;
        const clusterCy = allLotPts.length ? allLotPts.reduce((s, p) => s + p.y, 0) / allLotPts.length : mapH / 2;

        croquiLots.forEach((it, idx) => {
            if (it.type !== 'lot' || !it.coords || it.coords.length < 3 || !it.name) return;
            const sPts = it.coords.map(c => map.latLngToContainerPoint(c.ll));
            const minX = Math.min(...sPts.map(p => p.x)), maxX = Math.max(...sPts.map(p => p.x));
            const minY = Math.min(...sPts.map(p => p.y)), maxY = Math.max(...sPts.map(p => p.y));
            const cx = sPts.reduce((s, p) => s + p.x, 0) / sPts.length;
            const cy = sPts.reduce((s, p) => s + p.y, 0) / sPts.length;
            const fontSpec = '800 10px "Segoe UI", Arial, sans-serif';
            const centerBox = measurePillBox(cx, cy, it.name, fontSpec);
            const fitsInside = (maxX - minX) >= (centerBox.w + 16) && (maxY - minY) >= 40 && !boxOverlaps(centerBox);

            if (fitsInside) {
                occupiedBoxes.push(centerBox);
                drawTextPill(ctx, cx, cy, it.name, it.color, '#0f172a', 0.94, fontSpec);
            } else {
                // Posiciona fora do lote com linha-guia limpa apontando para o centroide, respeitando Quadro Técnico/Legenda/Mini-mapa
                let dirX = cx - clusterCx;
                let dirY = cy - clusterCy;
                if (Math.hypot(dirX, dirY) < 4) {
                    dirX = (idx % 2 === 0) ? -1 : 1;
                    dirY = (idx % 2 === 0) ? -0.4 : 0.4;
                }
                const dLen = Math.hypot(dirX, dirY) || 1;
                const ux = dirX / dLen, uy = dirY / dLen;
                const sideSign = ux >= 0 ? 1 : -1;
                const candidates = [
                    [cx + sideSign * 45, minY - 38],
                    [cx + sideSign * 85, minY - 34],
                    [cx, minY - 42],
                    [cx + ux * 95, cy + uy * 55],
                    [cx + sideSign * 105, cy - 35],
                    [cx + sideSign * 55, maxY + 36],
                    [cx, maxY + 38],
                    [cx + sideSign * 115, minY - 54],
                    [cx - sideSign * 45, minY - 54],
                    [cx + ux * 135, cy + uy * 85]
                ];
                let lx = cx, ly = Math.max(24, minY - 42);
                let foundSpot = false;
                for (const [tx, ty] of candidates) {
                    const clampedX = Math.max(centerBox.w / 2 + 12, Math.min(mapW - centerBox.w / 2 - 12, tx));
                    const clampedY = Math.max(22, Math.min(mapH - 36, ty));
                    const b = measurePillBox(clampedX, clampedY, it.name, fontSpec);
                    if (!boxOverlaps(b)) {
                        lx = clampedX; ly = clampedY;
                        occupiedBoxes.push(b);
                        foundSpot = true;
                        break;
                    }
                }
                if (!foundSpot) occupiedBoxes.push(measurePillBox(lx, ly, it.name, fontSpec));
                // Linha-guia (leader line) do rótulo até o interior da matrícula
                ctx.save();
                ctx.beginPath();
                ctx.moveTo(cx, cy);
                ctx.lineTo(lx, ly);
                ctx.strokeStyle = '#ffffff';
                ctx.lineWidth = 3.4;
                ctx.stroke();
                ctx.strokeStyle = it.color;
                ctx.lineWidth = 1.8;
                ctx.stroke();
                ctx.beginPath();
                ctx.arc(cx, cy, 3.6, 0, Math.PI * 2);
                ctx.fillStyle = it.color;
                ctx.fill();
                ctx.lineWidth = 1.4;
                ctx.strokeStyle = '#ffffff';
                ctx.stroke();
                ctx.restore();
                drawTextPill(ctx, lx, ly, it.name, it.color, '#0f172a', 0.96, fontSpec);
            }
        });

        // 8d. Pinos exatos dos vértices (V1..Vn / P1..Pn) cravados em 0.00 px — com pílula dupla para vértices de divisa compartilhados!
        vertexClusters.forEach(cl => {
            if (cl.singlePt) {
                const { it, c } = cl.singlePt;
                drawTeardropPin(ctx, cl.x, cl.y, it.color, '');
                drawTextPill(ctx, cl.x, cl.y + 12, `E ${c.e.toFixed(2)} · N ${c.n.toFixed(2)}`, it.color, '#0f172a', 0.94, '700 9.5px "Segoe UI", Arial, sans-serif');
                return;
            }
            if (cl.items.length === 1) {
                const v = cl.items[0];
                const r = 11.5;
                ctx.save();
                ctx.shadowColor = 'rgba(15, 23, 42, 0.45)';
                ctx.shadowBlur = 5;
                ctx.shadowOffsetY = 1.5;
                ctx.beginPath();
                ctx.arc(cl.x, cl.y, r, 0, Math.PI * 2);
                ctx.fillStyle = v.color;
                ctx.fill();
                ctx.shadowColor = 'transparent';
                ctx.lineWidth = 2;
                ctx.strokeStyle = '#ffffff';
                ctx.stroke();
                ctx.fillStyle = '#ffffff';
                ctx.font = '800 9.5px "Segoe UI", Arial, sans-serif';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(v.tag, cl.x, cl.y + 0.5);
                ctx.restore();
            } else {
                // Vértice compartilhado entre 2+ matrículas vizinhas: pílula bipartida centrada exatamente no vértice!
                const segW = 22, h = 21;
                const totalW = segW * cl.items.length;
                const rx = cl.x - totalW / 2;
                const ry = cl.y - h / 2;
                ctx.save();
                ctx.shadowColor = 'rgba(15, 23, 42, 0.45)';
                ctx.shadowBlur = 5;
                ctx.shadowOffsetY = 1.5;
                roundRectPath(ctx, rx, ry, totalW, h, 10.5);
                ctx.fillStyle = '#ffffff';
                ctx.fill();
                ctx.shadowColor = 'transparent';

                ctx.save();
                roundRectPath(ctx, rx, ry, totalW, h, 10.5);
                ctx.clip();
                cl.items.forEach((v, idx) => {
                    const sx = rx + idx * segW;
                    ctx.fillStyle = v.color;
                    ctx.fillRect(sx, ry, segW, h);
                    if (idx > 0) {
                        ctx.strokeStyle = '#ffffff';
                        ctx.lineWidth = 1.5;
                        ctx.beginPath();
                        ctx.moveTo(sx, ry);
                        ctx.lineTo(sx, ry + h);
                        ctx.stroke();
                    }
                    ctx.fillStyle = '#ffffff';
                    ctx.font = '800 9px "Segoe UI", Arial, sans-serif';
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(v.tag, sx + segW / 2, cl.y + 0.5);
                });
                ctx.restore();

                roundRectPath(ctx, rx, ry, totalW, h, 10.5);
                ctx.lineWidth = 2;
                ctx.strokeStyle = '#ffffff';
                ctx.stroke();
                ctx.restore();
            }
        });

        ctx.restore();
    }

    function drawCroquiMinimapOnCanvas(ctx, x, y, w) {
        const titleH = 17, mapH = 116, capH = 18;
        const totalH = titleH + mapH + capH;
        const c = (state.printLock && state.printLock.center) ? state.printLock.center : map.getCenter();

        ctx.save();
        ctx.shadowColor = 'rgba(15, 23, 42, 0.25)';
        ctx.shadowBlur = 8;
        ctx.shadowOffsetY = 2;
        roundRectPath(ctx, x, y, w, totalH, 6);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.shadowColor = 'transparent';

        ctx.save();
        roundRectPath(ctx, x, y, w, totalH, 6);
        ctx.clip();

        // Barra superior
        ctx.fillStyle = '#0d3b66';
        ctx.fillRect(x, y, w, titleH);
        ctx.fillStyle = '#ffffff';
        ctx.font = '700 9.5px "Segoe UI", Arial, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('Localização no Município', x + w / 2, y + titleH / 2 + 0.5);

        // Área do mini-mapa
        const mx = x, my = y + titleH, mw = w, mh = mapH;
        ctx.save();
        ctx.beginPath();
        ctx.rect(mx, my, mw, mh);
        ctx.clip();
        ctx.fillStyle = '#e0f2fe';
        ctx.fillRect(mx, my, mw, mh);

        const mm = state.printMini;
        let usedMiniMapProj = false;
        if (mm && mm.getContainer) {
            const mmRect = mm.getContainer().getBoundingClientRect();
            if (mmRect.width > 0 && mmRect.height > 0) {
                usedMiniMapProj = true;
                const sx = mw / mmRect.width, sy = mh / mmRect.height;
                mm.getContainer().querySelectorAll('.leaflet-tile-pane img.leaflet-tile').forEach(img => {
                    if (!img.complete || !img.naturalWidth) return;
                    const tr = img.getBoundingClientRect();
                    try {
                        ctx.drawImage(img, mx + (tr.left - mmRect.left) * sx, my + (tr.top - mmRect.top) * sy, tr.width * sx, tr.height * sy);
                    } catch (_) {}
                });
            }
        }

        // Desenho vetorial garantido dos bairros / limite municipal + retângulo de enquadramento
        const projMini = ll => {
            if (usedMiniMapProj && mm) {
                const mmSize = mm.getSize();
                const p = mm.latLngToContainerPoint(ll);
                return { x: mx + (p.x / (mmSize.x || mw)) * mw, y: my + (p.y / (mmSize.y || mh)) * mh };
            }
            const padB = map.getBounds().pad(2.2);
            const rx = (ll.lng - padB.getWest()) / Math.max(1e-6, padB.getEast() - padB.getWest());
            const ry = (padB.getNorth() - ll.lat) / Math.max(1e-6, padB.getNorth() - padB.getSouth());
            return { x: mx + rx * mw, y: my + ry * mh };
        };

        let bairroNome = '';
        const bg = layersMap && layersMap['limite_bairros_ipm'];
        if (bg && bg.eachLayer) {
            bg.eachLayer(l => {
                if (!l.feature || !l.feature.geometry) return;
                const inside = pointInGeom(c.lat, c.lng, l.feature.geometry);
                if (inside && !bairroNome) bairroNome = (l.feature.properties && l.feature.properties.Layer) || '';
                const g = l.feature.geometry;
                const polys = g.type === 'Polygon' ? [g.coordinates] : (g.type === 'MultiPolygon' ? g.coordinates : []);
                if (!polys.length) return;
                ctx.beginPath();
                polys.forEach(rings => rings.forEach(ring => {
                    ring.forEach((coord, idx) => {
                        const pt = projMini(L.latLng(coord[1], coord[0]));
                        if (idx === 0) ctx.moveTo(pt.x, pt.y);
                        else ctx.lineTo(pt.x, pt.y);
                    });
                    ctx.closePath();
                }));
                if (inside) {
                    ctx.fillStyle = 'rgba(230, 57, 70, 0.25)';
                    ctx.fill('evenodd');
                } else if (!usedMiniMapProj) {
                    ctx.fillStyle = '#f8fafc';
                    ctx.fill('evenodd');
                }
                ctx.strokeStyle = '#0d3b66';
                ctx.lineWidth = inside ? 1.6 : 0.85;
                ctx.stroke();
            });
        }

        // Retângulo vermelho de enquadramento + ponto central
        const mb = map.getBounds();
        const nw = projMini(mb.getNorthWest());
        const se = projMini(mb.getSouthEast());
        const rw = Math.max(6, se.x - nw.x);
        const rh = Math.max(6, se.y - nw.y);
        ctx.fillStyle = 'rgba(230, 57, 70, 0.20)';
        ctx.strokeStyle = '#e63946';
        ctx.lineWidth = 2;
        ctx.fillRect(nw.x, nw.y, rw, rh);
        ctx.strokeRect(nw.x, nw.y, rw, rh);

        const cp = projMini(c);
        ctx.beginPath();
        ctx.arc(cp.x, cp.y, 3.8, 0, Math.PI * 2);
        ctx.fillStyle = '#e63946';
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
        ctx.restore();

        // Legenda inferior do bairro
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(x, y + titleH + mapH, w, capH);
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.moveTo(x, y + titleH + mapH);
        ctx.lineTo(x + w, y + titleH + mapH);
        ctx.stroke();
        ctx.fillStyle = '#0d3b66';
        ctx.font = '700 9.5px "Segoe UI", Arial, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const capTxt = bairroNome ? `Bairro: ${bairroNome}` : 'Matinhos - PR';
        ctx.fillText(capTxt, x + w / 2, y + titleH + mapH + capH / 2 + 0.5, w - 8);

        ctx.restore();
        roundRectPath(ctx, x, y, w, totalH, 6);
        ctx.strokeStyle = '#0d3b66';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.restore();
    }

    function drawCroquiLegendOnCanvas(ctx, entries, pos, mapW, mapH, showMini) {
        if (!entries || !entries.length) return;
        const list = entries.slice(0, 14);
        ctx.save();
        ctx.font = '600 9.5px "Segoe UI", Arial, sans-serif';
        const rowH = 14;
        const pad = 8;
        const headH = 17;
        let maxTextW = 70;
        list.forEach(it => {
            maxTextW = Math.max(maxTextW, Math.min(205, Math.ceil(ctx.measureText(it.label).width)));
        });
        const boxW = Math.min(242, maxTextW + pad * 2 + 18);
        const boxH = pad * 2 + headH + list.length * rowH;

        let bx = 10, by = mapH - boxH - 10;
        if (pos === 'tl') { bx = 10; by = 10; }
        else if (pos === 'br') { bx = mapW - boxW - 10; by = showMini ? (mapH - 165 - boxH - 8) : (mapH - boxH - 10); }
        by = Math.max(10, by);

        ctx.shadowColor = 'rgba(15, 23, 42, 0.2)';
        ctx.shadowBlur = 6;
        ctx.shadowOffsetY = 2;
        roundRectPath(ctx, bx, by, boxW, boxH, 6);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
        ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.strokeStyle = '#0d3b66';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        ctx.fillStyle = '#0d3b66';
        ctx.font = '800 10.5px "Segoe UI", Arial, sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText('Legenda', bx + pad, by + pad - 1);
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(bx + pad, by + pad + 13);
        ctx.lineTo(bx + boxW - pad, by + pad + 13);
        ctx.stroke();

        ctx.font = '600 9.2px "Segoe UI", Arial, sans-serif';
        ctx.textBaseline = 'middle';
        list.forEach((it, idx) => {
            const ry = by + pad + headH + idx * rowH + rowH / 2 - 1;
            const sx = bx + pad, sy = ry - 4.5, sw = 12, sh = 9;
            if (String(it.color).startsWith('linear-gradient')) {
                const grd = ctx.createLinearGradient(sx, sy, sx + sw, sy + sh);
                grd.addColorStop(0, '#72075e');
                grd.addColorStop(0.5, '#ff7d00');
                grd.addColorStop(1, '#437600');
                ctx.fillStyle = grd;
            } else {
                ctx.fillStyle = it.color || '#64748b';
            }
            roundRectPath(ctx, sx, sy, sw, sh, 2);
            ctx.fill();
            if (it.border) {
                ctx.strokeStyle = it.border;
                ctx.lineWidth = 1;
                ctx.stroke();
            }
            ctx.fillStyle = '#0f172a';
            let lbl = it.label || '';
            const avail = boxW - pad * 2 - 17;
            while (lbl.length > 6 && ctx.measureText(lbl).width > avail) {
                lbl = lbl.slice(0, -2);
            }
            if (lbl !== it.label) lbl += '…';
            ctx.fillText(lbl, sx + 17, ry + 0.5);
        });
        ctx.restore();
    }

    function drawCroquiLotsTableOnCanvas(ctx, lots, placeBottomLeft, mapH) {
        if (!lots || !lots.length) return;
        const totalVerts = lots.reduce((acc, it) => acc + (it.coords ? it.coords.length : 0), 0);
        const showCoords = totalVerts > 0 && totalVerts <= 12;

        const vRows = [];
        if (showCoords) {
            lots.forEach(it => {
                (it.coords || []).forEach((c, i) => {
                    vRows.push({
                        color: it.color,
                        tag: it.type === 'point' ? `P${c.v}` : `V${c.v}`,
                        e: c.e.toFixed(2),
                        n: c.n.toFixed(2),
                        side: (it.type === 'lot' && it.sides && it.sides[i]) ? fmtDist(it.sides[i].d) : '—'
                    });
                });
            });
        }

        const pad = 8;
        const titleH = 16;
        const sumRowH = 13.5;
        const tblHeadH = showCoords ? 15 : 0;
        const tblRowH = 12.5;
        const boxW = showCoords ? 246 : 232;
        const boxH = pad * 2 + titleH + lots.length * sumRowH + (showCoords ? (6 + tblHeadH + vRows.length * tblRowH) : 0);
        const bx = 10;
        const by = placeBottomLeft ? Math.max(10, mapH - boxH - 10) : 10;

        ctx.save();
        ctx.shadowColor = 'rgba(15, 23, 42, 0.22)';
        ctx.shadowBlur = 6;
        ctx.shadowOffsetY = 2;
        roundRectPath(ctx, bx, by, boxW, boxH, 6);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
        ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.strokeStyle = '#0d3b66';
        ctx.lineWidth = 1.5;
        ctx.stroke();

        ctx.fillStyle = '#0d3b66';
        ctx.font = '800 10px "Segoe UI", Arial, sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText('Quadro Técnico — SIRGAS 2000 / UTM 22S', bx + pad, by + pad - 1);
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(bx + pad, by + pad + 12.5);
        ctx.lineTo(bx + boxW - pad, by + pad + 12.5);
        ctx.stroke();

        let cy = by + pad + titleH;
        lots.forEach(it => {
            ctx.beginPath();
            ctx.arc(bx + pad + 4, cy + 5.5, 4, 0, Math.PI * 2);
            ctx.fillStyle = it.color || '#0284c7';
            ctx.fill();
            ctx.fillStyle = '#0f172a';
            ctx.font = '700 8.8px "Segoe UI", Arial, sans-serif';
            const lineTxt = it.type === 'point'
                ? `${it.name}: E ${it.coords[0].e.toFixed(2)} · N ${it.coords[0].n.toFixed(2)}`
                : `${it.name}: ${fmtArea(it.area)} · P=${fmtDist(it.perimeter)}`;
            ctx.fillText(lineTxt, bx + pad + 12, cy + 1, boxW - pad * 2 - 13);
            cy += sumRowH;
        });

        if (showCoords) {
            cy += 4;
            const cols = [bx + pad, bx + pad + 38, bx + pad + 106, bx + pad + 178];
            ctx.fillStyle = '#f1f5f9';
            ctx.fillRect(bx + pad - 2, cy, boxW - pad * 2 + 4, tblHeadH - 1);
            ctx.fillStyle = '#0d3b66';
            ctx.font = '800 8.3px Consolas, monospace';
            ctx.fillText('Vért.', cols[0], cy + 2.5);
            ctx.fillText('Este E (m)', cols[1], cy + 2.5);
            ctx.fillText('Norte N (m)', cols[2], cy + 2.5);
            ctx.fillText('Lado', cols[3], cy + 2.5);
            cy += tblHeadH;

            ctx.font = '600 8.2px Consolas, monospace';
            vRows.forEach(r => {
                ctx.strokeStyle = '#e2e8f0';
                ctx.lineWidth = 0.7;
                ctx.beginPath();
                ctx.moveTo(bx + pad - 2, cy - 1);
                ctx.lineTo(bx + boxW - pad + 2, cy - 1);
                ctx.stroke();
                ctx.fillStyle = r.color || '#0284c7';
                ctx.fillText((lots.length > 1 ? '● ' : '') + r.tag, cols[0], cy + 1.5);
                ctx.fillStyle = '#0f172a';
                ctx.fillText(r.e, cols[1], cy + 1.5);
                ctx.fillText(r.n, cols[2], cy + 1.5);
                ctx.fillText(r.side, cols[3], cy + 1.5);
                cy += tblRowH;
            });
        }
        ctx.restore();
    }

    function renderFullCroquiCanvasSync(scale = 2.5, bmpMap = null) {
        const fr = $('print-frame');
        if (!fr || !window.map) return null;
        const frRect = fr.getBoundingClientRect();
        const mapRect = map.getContainer().getBoundingClientRect();
        const sheetW = Math.max(320, Math.round(frRect.width));
        const sheetH = Math.max(240, Math.round(frRect.height));
        const headH = Math.max(48, Math.round(mapRect.top - frRect.top));
        const mapW = Math.max(200, Math.round(mapRect.width));
        const mapH = Math.max(150, Math.round(mapRect.height));
        const footY = headH + mapH;
        const footH = Math.max(20, sheetH - footY);

        const canvas = document.createElement('canvas');
        canvas.width = Math.round(sheetW * scale);
        canvas.height = Math.round(sheetH * scale);
        const ctx = canvas.getContext('2d');
        ctx.scale(scale, scale);

        // Fundo branco da folha
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, sheetW, sheetH);

        const showDims = $('pr-show-dims') ? $('pr-show-dims').checked : !!state.showLotDims;
        const showLeg = $('pr-legend') ? $('pr-legend').checked : true;
        const legPos = $('pr-legend-pos') ? $('pr-legend-pos').value : 'bl';
        const showVTable = $('pr-show-vtable') ? $('pr-show-vtable').checked : true;
        const showMini = $('pr-show-minimap') ? $('pr-show-minimap').checked : true;

        const entries = legendEntries();
        const lots = collectCroquiLots();
        const gs = getGraphicScaleSpec();
        const sbx = Math.round((mapW - gs.totalPx) / 2);
        const sby = mapH - 28;

        // Caixas reservadas dos painéis do croqui para evitar que rótulos/cotas entrem debaixo do Quadro Técnico, Legenda ou Mini-mapa
        const hudBoxes = [
            { x1: mapW - 48, y1: 6, x2: mapW - 6, y2: 48 }, // Rosa dos Ventos
            { x1: sbx - 12, y1: sby - 8, x2: sbx + gs.totalPx + 12, y2: mapH } // Escala Gráfica
        ];
        if (showMini) {
            hudBoxes.push({ x1: mapW - 186, y1: mapH - 166, x2: mapW, y2: mapH });
        }
        if (showLeg && entries.length) {
            const lCount = Math.min(14, entries.length);
            const lBoxW = 246;
            const lBoxH = 16 + 17 + lCount * 14 + 6;
            let lbx = 8, lby = mapH - lBoxH - 8;
            if (legPos === 'tl') { lbx = 8; lby = 8; }
            else if (legPos === 'br') { lbx = mapW - lBoxW - 8; lby = showMini ? (mapH - 165 - lBoxH - 6) : (mapH - lBoxH - 8); }
            hudBoxes.push({ x1: lbx, y1: Math.max(6, lby), x2: lbx + lBoxW, y2: Math.max(6, lby) + lBoxH });
        }
        if (showVTable && lots.length) {
            const totalVerts = lots.reduce((acc, it) => acc + (it.coords ? it.coords.length : 0), 0);
            const showCoords = totalVerts > 0 && totalVerts <= 12;
            const tBoxW = (showCoords ? 246 : 232) + 8;
            const tBoxH = 16 + 16 + lots.length * 13.5 + (showCoords ? (6 + 15 + totalVerts * 12.5) : 0) + 8;
            const placeBL = !!(showLeg && entries.length && legPos === 'tl');
            const tby = placeBL ? Math.max(6, mapH - tBoxH - 8) : 6;
            hudBoxes.push({ x1: 6, y1: tby, x2: 10 + tBoxW, y2: tby + tBoxH });
        }

        // 1. Área do Mapa (recortada exatamente em 0, headH, mapW, mapH)
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, headH, mapW, mapH);
        ctx.clip();
        ctx.translate(0, headH);

        renderMapAreaToCanvas(ctx, mapRect, mapW, mapH, bmpMap, showDims, hudBoxes);

        // Rosa dos Ventos (Norte)
        const nx = mapW - 27, ny = 27;
        ctx.save();
        ctx.shadowColor = 'rgba(15, 23, 42, 0.22)';
        ctx.shadowBlur = 5;
        ctx.beginPath();
        ctx.arc(nx, ny, 17, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
        ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.strokeStyle = '#0d3b66';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.fillStyle = '#0d3b66';
        ctx.font = '800 9.5px "Segoe UI", Arial, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('N', nx, ny - 6.5);
        ctx.beginPath();
        ctx.moveTo(nx, ny - 1);
        ctx.lineTo(nx + 4.5, ny + 10);
        ctx.lineTo(nx, ny + 7.2);
        ctx.lineTo(nx - 4.5, ny + 10);
        ctx.closePath();
        ctx.fill();
        ctx.restore();

        // Escala Gráfica Métrica (centro inferior)
        ctx.save();
        roundRectPath(ctx, sbx - 7, sby - 4, gs.totalPx + 14, 22, 4);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
        ctx.fill();
        ctx.strokeStyle = '#0d3b66';
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = '#0f172a';
        ctx.font = '700 8.5px "Segoe UI", Arial, sans-serif';
        ctx.textBaseline = 'top';
        ctx.textAlign = 'left';
        ctx.fillText('0', sbx, sby - 2);
        ctx.textAlign = 'center';
        ctx.fillText(gs.midLabel, sbx + gs.segPx, sby - 2);
        ctx.textAlign = 'right';
        ctx.fillText(gs.unitLabel, sbx + gs.totalPx, sby - 2);
        ctx.fillStyle = '#0d3b66';
        ctx.fillRect(sbx, sby + 9, gs.segPx, 5);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(sbx + gs.segPx, sby + 9, gs.segPx, 5);
        ctx.strokeStyle = '#0d3b66';
        ctx.lineWidth = 1;
        ctx.strokeRect(sbx, sby + 9, gs.totalPx, 5);
        ctx.restore();

        // Legenda, Quadro Técnico e Mini-mapa
        if (showLeg && entries.length) {
            drawCroquiLegendOnCanvas(ctx, entries, legPos, mapW, mapH, showMini);
        }
        if (showVTable && lots.length) {
            const placeBL = !!(showLeg && entries.length && legPos === 'tl');
            drawCroquiLotsTableOnCanvas(ctx, lots, placeBL, mapH);
        }
        if (showMini) {
            drawCroquiMinimapOnCanvas(ctx, mapW - 180, mapH - 161, 170);
        }

        ctx.restore();

        // Moldura externa da área do mapa
        ctx.save();
        ctx.strokeStyle = '#0d3b66';
        ctx.lineWidth = 2;
        ctx.strokeRect(1, headH, mapW - 2, mapH);
        ctx.restore();

        // 2. Cabeçalho Institucional (.pf-head)
        const title = ($('pr-title') && $('pr-title').value.trim()) ? $('pr-title').value.trim() : 'Geoportal de Matinhos';
        const sub = ($('pr-sub') && $('pr-sub').value.trim()) ? $('pr-sub').value.trim() : 'Croqui de Localização e Consulta Territorial';
        const who = GeoAuth.isStaff() ? `Servidor: ${GeoAuth.email()} (Uso Interno)` : 'Consulta Pública';
        const scaleTxt = getApproxScale();

        ctx.save();
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, sheetW, headH);
        ctx.fillStyle = '#0d3b66';
        ctx.fillRect(0, headH - 3, sheetW, 3);

        // Logo no canto superior direito
        const logoImg = document.querySelector('.pf-logo-img') || document.querySelector('.brand-logo');
        let logoCardW = 0;
        if (logoImg && logoImg.complete && logoImg.naturalWidth > 0) {
            const cardH = Math.min(52, headH - 12);
            const imgH = cardH - 6;
            const imgW = Math.round(imgH * (logoImg.naturalWidth / logoImg.naturalHeight));
            logoCardW = imgW + 12;
            const lx = sheetW - 14 - logoCardW;
            const ly = Math.round((headH - 3 - cardH) / 2);
            roundRectPath(ctx, lx, ly, logoCardW, cardH, 6);
            ctx.fillStyle = '#ffffff';
            ctx.fill();
            ctx.strokeStyle = '#cbd5e1';
            ctx.lineWidth = 1.2;
            ctx.stroke();
            try {
                ctx.drawImage(logoImg, lx + 6, ly + 3, imgW, imgH);
            } catch (_) {}
        }

        const metaRightX = sheetW - 14 - (logoCardW ? logoCardW + 10 : 0);
        ctx.textAlign = 'right';
        ctx.textBaseline = 'top';
        ctx.fillStyle = '#0d3b66';
        ctx.font = '800 11.5px "Segoe UI", Arial, sans-serif';
        ctx.fillText('PREFEITURA MUNICIPAL DE MATINHOS', metaRightX, Math.max(6, Math.round(headH * 0.14)));
        ctx.fillStyle = '#00796b';
        ctx.font = '700 10.5px "Segoe UI", Arial, sans-serif';
        ctx.fillText('Secretaria Municipal de Urbanismo e Planejamento Urbano', metaRightX, Math.max(20, Math.round(headH * 0.40)));
        ctx.fillStyle = '#334155';
        ctx.font = '600 9.5px "Segoe UI", Arial, sans-serif';
        ctx.fillText(`${new Date().toLocaleDateString('pt-BR')} • ${who} • Escala aprox. ${scaleTxt}`, metaRightX, Math.max(34, Math.round(headH * 0.66)));

        const maxLeftW = Math.max(160, metaRightX - 315);
        ctx.textAlign = 'left';
        ctx.fillStyle = '#0d3b66';
        ctx.font = '800 17px "Segoe UI", Arial, sans-serif';
        ctx.fillText(title, 14, Math.max(8, Math.round(headH * 0.17)), maxLeftW);
        ctx.fillStyle = '#475569';
        ctx.font = '600 11px "Segoe UI", Arial, sans-serif';
        ctx.fillText(sub, 14, Math.max(30, Math.round(headH * 0.56)), maxLeftW);
        ctx.restore();

        // 3. Rodapé (.pf-foot)
        const c = (state.printLock && state.printLock.center) ? state.printLock.center : map.getCenter();
        const u = toUTM22S(c.lat, c.lng);
        ctx.save();
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, footY, sheetW, footH);
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, footY);
        ctx.lineTo(sheetW, footY);
        ctx.stroke();

        const fyMid = footY + footH / 2 + 0.5;
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'left';
        ctx.fillStyle = '#0f172a';
        ctx.font = '700 9.5px "Segoe UI", Arial, sans-serif';
        ctx.fillText(`SIRGAS 2000 • Centro do Croqui: UTM 22S E ${u.x} m, N ${u.y} m (${c.lat.toFixed(5)}°, ${c.lng.toFixed(5)}°)`, 10, fyMid);
        ctx.textAlign = 'right';
        ctx.fillStyle = '#475569';
        ctx.font = '600 9.5px "Segoe UI", Arial, sans-serif';
        ctx.fillText('Geoportal Oficial de Matinhos • Documento informativo', sheetW - 10, fyMid);
        ctx.restore();

        return canvas;
    }

    async function renderFullCroquiCanvas(scale = 2.5) {
        if (!window.map) return null;
        map.stop();
        await waitForMapTilesSettled(700);
        const mapRect = map.getContainer().getBoundingClientRect();
        const bmpMap = await preloadUncleanTileBitmaps(mapRect);
        return renderFullCroquiCanvasSync(scale, bmpMap);
    }

    function mountPrintRasterDataUrl(dataUrl) {
        let rs = $('print-raster-sheet');
        if (!rs) {
            rs = document.createElement('div');
            rs.id = 'print-raster-sheet';
            rs.innerHTML = '<img id="print-raster-img" alt="Croqui de Impressão - Geoportal de Matinhos">';
            document.body.appendChild(rs);
        }
        const img = $('print-raster-img');
        if (img) img.src = dataUrl;
        document.body.classList.add('print-raster-ready');
        return img;
    }

    async function doPrint() {
        const fr = $('print-frame');
        if (!fr || !window.map) return;

        const c = map.getCenter();
        const z = map.getZoom();
        state.printLock = { center: L.latLng(c.lat, c.lng), zoom: z };

        const dims = getPaperDimsMM();
        let st = $('print-page-style');
        if (!st) { st = document.createElement('style'); st.id = 'print-page-style'; document.head.appendChild(st); }
        st.textContent = `@page { size: ${dims.paper} ${dims.orient}; margin: 6mm; }`;

        toast('Preparando croqui 1:1 para impressão / PDF...', 'info', 1800);
        state.isPrintingNow = true;
        try {
            const canvas = await renderFullCroquiCanvas(3.0);
            if (canvas) {
                const img = mountPrintRasterDataUrl(canvas.toDataURL('image/png'));
                if (img && img.decode) {
                    try { await img.decode(); } catch (_) {}
                }
            }
            await new Promise(r => setTimeout(r, 60));
            window.print();
        } catch (err) {
            console.error('Erro ao preparar impressão do croqui:', err);
            window.print();
        } finally {
            setTimeout(() => { state.isPrintingNow = false; }, 400);
        }
    }

    async function downloadCroquiImage() {
        const fr = $('print-frame');
        if (!fr) {
            toast('Abra o painel de impressão para visualizar o croqui.', 'err');
            return;
        }
        toast('Gerando imagem do croqui em alta resolução (PNG)...', 'info', 2000);
        try {
            const canvas = await renderFullCroquiCanvas(2.5);
            if (!canvas) throw new Error('Falha ao compor o canvas do croqui.');
            canvas.toBlob(blob => {
                if (!blob) { toast('Falha ao codificar PNG do croqui.', 'err'); return; }
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.download = `croqui_matinhos_${new Date().toISOString().slice(0, 10)}.png`;
                link.href = url;
                document.body.appendChild(link);
                link.click();
                link.remove();
                setTimeout(() => URL.revokeObjectURL(url), 4000);
                toast('Imagem do croqui baixada com sucesso (alinhamento 1:1)!', 'ok', 3200);
            }, 'image/png');
        } catch (err) {
            console.error('Erro na exportação PNG:', err);
            toast('Não foi possível exportar o PNG do croqui.', 'err', 4000);
        }
    }

    /* ---------- tela cheia, modo escuro, mini-mapa ---------- */
    function toggleFullscreen() {
        if (!document.fullscreenElement) document.documentElement.requestFullscreen && document.documentElement.requestFullscreen().catch(() => toast('Tela cheia não permitida pelo navegador.', 'err'));
        else document.exitFullscreen();
    }

    function setDark(on) {
        document.body.classList.toggle('dark', on);
        const b = $('dock-dark');
        if (b) {
            b.classList.toggle('active', on);
            b.innerHTML = `<i class="fa-solid ${on ? 'fa-sun' : 'fa-moon'}"></i><span>${on ? 'Modo Claro' : 'Modo Escuro'}</span>`;
        }
        try { localStorage.setItem('geoportal-dark', on ? '1' : '0'); } catch (e) { /* ignore */ }
    }
    function toggleDark() { setDark(!document.body.classList.contains('dark')); }

    function toggleMinimap() {
        const b = $('dock-minimap');
        if (state.minimap) { state.minimap.remove(); state.minimap = null; b.classList.remove('active'); return; }
        if (!(L.Control && L.Control.MiniMap)) { toast('Mini-mapa não carregado (verifique a internet).', 'err'); return; }
        const tiles = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 17, attribution: '' });
        state.minimap = new L.Control.MiniMap(tiles, { position: 'bottomright', width: 170, height: 150, zoomLevelOffset: -5, toggleDisplay: true, aimingRectOptions: { color: '#e63946', weight: 2 } }).addTo(map);
        b.classList.add('active');
    }

    /* ---------- CAMADAS E DADOS RESTRITOS (SERVIDORES) ---------- */
    function genericStyle(def) {
        return { color: def.color || '#444', weight: def.weight || 1.5, dashArray: def.dashArray || null, fill: def.fill !== false, fillColor: def.fillColor || def.color || '#888', fillOpacity: def.fillOpacity != null ? def.fillOpacity : 0.4 };
    }

    function buildTechnicalCentroidsLayer() {
        const id = 'restrito_centroides_loteamentos';
        const def = {
            id,
            title: 'Centróides e Códigos Técnicos de Loteamentos',
            color: '#15803d',
            fillColor: '#22c55e'
        };
        const group = L.layerGroup();
        const lotGroup = layersMap['loteamento_por_bairro'];
        if (lotGroup && lotGroup.eachLayer) {
            lotGroup.eachLayer(l => {
                if (!l.getBounds || !l.feature) return;
                const center = l.getBounds().getCenter();
                const p = l.feature.properties || {};
                const u = toUTM22S(center.lat, center.lng);
                const area = calculateApproxArea(l.feature.geometry);
                const per = calcPerimeter(l.feature.geometry);
                const marker = L.circleMarker(center, {
                    radius: 5,
                    color: '#14532d',
                    fillColor: '#22c55e',
                    fillOpacity: 0.9,
                    weight: 2
                });
                marker.layerDef = def;
                marker.bindTooltip(`<b>[COD-${p.fid || 'S/N'}] ${esc(p.Loteamento || 'Loteamento')}</b><br>Bairro: ${esc(p.Bairro || '-')}<br>Área: ${fmtArea(area)} | Perím: ${fmtDist(per)}<br>UTM Centro: E ${u.x} N ${u.y}`, { direction: 'top' });
                marker.on('click', () => {
                    displayFeatureDetails(l.feature, l.layerDef || def, center);
                });
                group.addLayer(marker);
            });
        }
        layersMap[id] = group;
        state.restrictedIds.add(id);
        return def;
    }

    function getCasingStyle(feature, def) {
        const base = (window.getLineFeatureStyle ? window.getLineFeatureStyle(feature, def) : { weight: def.weight || 2.5 });
        let casingColor = '#0F172A';
        let extra = 2.0;
        if (def.categories) {
            const v = (feature.properties || {})[def.categorized_by];
            const cat = def.categories.find(c => c.value !== null && c.value === v) || def.categories.find(c => c.value === null);
            if (cat && cat.casingColor) casingColor = cat.casingColor;
            if (cat && cat.casingExtra != null) extra = cat.casingExtra;
        }
        return {
            color: casingColor,
            weight: (base.weight || 2.5) + extra,
            dashArray: null,
            lineCap: 'round',
            lineJoin: 'round',
            fill: false,
            opacity: 0.92
        };
    }

    function getRestrictedPolygonStyle(feature, def) {
        if (!def || !def.categorized_by || !Array.isArray(def.categories) || !def.categories.length) {
            return genericStyle(def || {});
        }
        const props = (feature && feature.properties) ? feature.properties : {};
        const val = props[def.categorized_by];
        const cat = def.categories.find(c => c.value !== null && c.value === val)
            || def.categories.find(c => c.value === null);
        const fillColor = (cat && cat.color) ? cat.color : (def.fillColor || '#94a3b8');
        const strokeColor = (cat && cat.stroke) ? cat.stroke : (def.color || '#232323');
        let fillOpacity = (cat && cat.fillOpacity != null)
            ? cat.fillOpacity
            : (def.fillOpacity != null ? def.fillOpacity : 0.65);
        let strokeOpacity = 0.85;
        let weight = (cat && cat.weight != null)
            ? cat.weight
            : (def.weight != null ? def.weight : 1.1);
        const dashArray = (cat && cat.dashArray !== undefined) ? cat.dashArray : (def.dashArray || null);

        if (def.is_zoneamento) {
            const slider = $('opacity-slider');
            if (slider) {
                const v = parseInt(slider.value, 10);
                if (!isNaN(v)) fillOpacity = v / 100;
            }
            const sel = $('zone-filter-select');
            const zf = sel ? sel.value : 'ALL';
            if (zf && zf !== 'ALL') {
                if (val === zf) {
                    weight = 2.6;
                    strokeOpacity = 1;
                    fillOpacity = Math.min(0.88, fillOpacity + 0.15);
                } else {
                    fillOpacity = 0.06;
                    strokeOpacity = 0.16;
                    weight = 0.6;
                }
            }
        }
        return {
            color: strokeColor,
            weight,
            opacity: strokeOpacity,
            dashArray,
            fill: def.fill !== false,
            fillColor,
            fillOpacity
        };
    }

    window.getRestrictedPolygonStyle = getRestrictedPolygonStyle;

    window.refreshRestrictedZoningStyle = function () {
        state.restrictedDefsById.forEach((def, id) => {
            if (def && def.is_zoneamento && layersMap[id] && layersMap[id].setStyle) {
                layersMap[id].setStyle(feature => getRestrictedPolygonStyle(feature, def));
            }
        });
    };

    function buildBadgeStyle(def) {
        if (def.is_zoneamento) {
            return 'background: linear-gradient(135deg, #72075e 0%, #ef26b7 28%, #ff7d00 58%, #f4d306 80%, #437600 100%); border: 1.5px solid #232323;';
        }
        if (def.type === 'point') {
            if (def.marker_shape === 'triangle') {
                return `background: ${esc(def.color || '#139b48')}; clip-path: polygon(50% 8%, 95% 92%, 5% 92%); border: none;`;
            }
            return `background: ${esc(def.color || '#139b48')}; border-radius: 50%; border: 1.5px solid #fff; box-shadow: 0 0 0 1px ${esc(def.color || '#139b48')};`;
        }
        if (def.type === 'label') {
            return 'background: #ffffff; border: 1.5px dashed #475569; color: #0f172a; font-size: 9px; font-weight: 800; display: inline-flex; align-items: center; justify-content: center;';
        }
        if (def.type === 'line' && def.categories && def.categories.length) {
            const cols = def.categories.filter(c => c.value !== null && c.color).slice(0, 5).map(c => c.color);
            if (cols.length >= 2) {
                return `background: linear-gradient(90deg, ${cols.join(', ')}); height: 6px; align-self: center; border: 1px solid rgba(15,23,42,0.45);`;
            }
            if (cols.length === 1) {
                return `background: ${cols[0]}; height: 6px; align-self: center;`;
            }
        }
        if (def.type === 'line') {
            const isDash = !!def.dashArray;
            if (isDash) {
                return `background: transparent; height: 0; align-self: center; border-top: 3px dashed ${esc(def.color === '#ffffff' ? '#475569' : (def.color || '#16a34a'))};`;
            }
            return `background: ${esc(def.color || '#16a34a')}; height: 5px; align-self: center; border: 1px solid rgba(15,23,42,0.25);`;
        }
        if (def.type === 'polygon' && !def.is_zoneamento && Array.isArray(def.categories) && def.categories.length >= 2) {
            const cols = def.categories.filter(c => c.color).slice(0, 5).map(c => c.color);
            if (cols.length >= 2) {
                const borderStyle = def.dashArray ? 'dashed' : 'solid';
                return `background: linear-gradient(135deg, ${cols.join(', ')}); border: 1.5px ${borderStyle} ${esc(def.color || '#234b23')};`;
            }
        }
        const borderStyle = def.dashArray ? 'dashed' : 'solid';
        const bg = def.fill === false ? 'transparent' : esc(def.fillColor || def.color || '#16a34a');
        return `background:${bg};border:2px ${borderStyle} ${esc(def.color || '#14532d')};`;
    }

    function buildLineLegendHTML(def) {
        if (!def.categories || !def.categories.length) return '';
        if (def.type === 'polygon' && def.is_zoneamento) {
            const items = def.categories.map(c => {
                const shortLbl = String(c.label || c.value || '').split(' - ')[0];
                return `<span class="line-legend-item" title="${esc(c.label || c.value || '')}"><i class="line-sw" style="width:10px;height:10px;border-radius:2px;background:${esc(c.color)};border:1px solid rgba(15,23,42,0.45);"></i>${esc(shortLbl)}</span>`;
            });
            return `<span class="line-legend">${items.join('')}</span>`;
        }
        if (def.type === 'polygon') {
            const items = def.categories
                .filter(c => c.value !== null || c.label)
                .map(c => {
                    const borderStyle = c.dashArray ? 'dashed' : 'solid';
                    const strokeCol = c.stroke || def.color || '#234b23';
                    return `<span class="line-legend-item" title="${esc(c.value || c.label || '')}"><i class="line-sw" style="width:10px;height:10px;border-radius:2px;background:${esc(c.color)};border:1.5px ${borderStyle} ${esc(strokeCol)};"></i>${esc(c.label || c.value || '')}</span>`;
                });
            return `<span class="line-legend">${items.join('')}</span>`;
        }
        if (def.type !== 'line') return '';
        const items = def.categories
            .filter(c => c.value !== null || c.label)
            .map(c => {
                const isDashed = !!c.dashArray;
                const swStyle = isDashed
                    ? `border-top:3px dashed ${esc(c.color)};background:transparent;`
                    : `background:${esc(c.color)};border:1px solid rgba(15,23,42,0.35);`;
                return `<span class="line-legend-item"><i class="line-sw" style="${swStyle}"></i>${esc(c.label || c.value || 'Outros')}</span>`;
            });
        return `<span class="line-legend">${items.join('')}</span>`;
    }

    function syncStaffSectionVisibility() {
        const locked = $('staff-locked-panel');
        const unlocked = $('staff-internal-groups');
        const staff = !!(window.GeoAuth && GeoAuth.isStaff());
        if (locked) locked.style.display = staff ? 'none' : 'block';
        if (unlocked) unlocked.style.display = staff ? 'block' : 'none';
    }

    function buildRestrictedGroup(defs, projectsMeta) {
        const unlockedContainer = $('staff-internal-groups');
        if (state.restrictedGroupEl) {
            state.restrictedGroupEl.remove();
            state.restrictedGroupEl = null;
        }
        if (unlockedContainer) unlockedContainer.innerHTML = '';
        syncStaffSectionVisibility();
        if (!GeoAuth.isStaff()) return;

        const targetHost = unlockedContainer || $('tab-camadas');
        if (!targetHost) return;

        const wrapper = document.createElement('div');
        wrapper.className = 'staff-unlocked-wrapper';

        // Banner institucional de Servidores Internos
        const banner = document.createElement('div');
        banner.className = 'staff-section-banner';
        banner.innerHTML = `
            <div class="staff-section-banner-left">
                <i class="fa-solid fa-user-shield"></i>
                <div>
                    <div class="staff-section-banner-title">Servidores Internos</div>
                    <div class="staff-section-banner-sub">${esc(GeoAuth.email())}</div>
                </div>
            </div>
            <span class="badge-staff">ATIVO</span>`;
        wrapper.appendChild(banner);

        // Agrupar camadas por projeto (Zoneamento Revisado e Malha Viária Revisada primeiro, depois REURB / Internas)
        const defaultProjects = [
            {
                id: 'Projeto_Zoneamento_REVISAO',
                title: 'Zoneamento — Revisão Técnica (R02)',
                subtitle: 'Projeto de Revisão R02 · Análise exclusiva do corpo técnico',
                badge: 'EM REVISÃO',
                icon: 'fa-layer-group',
                notice: 'Proposta de revisão do Zoneamento e Uso do Solo (R02) para análise técnica interna. O zoneamento vigente permanece mantido e ativo para consulta pública e comparação.'
            },
            {
                id: 'Projeto_Viario_REVISAO',
                title: 'Malha Viária — Revisão Técnica',
                subtitle: 'Lei nº 2.735/2025 · Versão em análise pela equipe',
                badge: 'EM REVISÃO',
                icon: 'fa-road',
                notice: 'Versão revisada e saneada para validação da equipe. A malha original permanece ativa no acesso público.'
            },
            {
                id: 'Projeto_areas_irregulares',
                title: 'Áreas Irregulares (REURB) & Dados Técnicos',
                subtitle: 'Regularização Fundiária e Camadas Internas',
                badge: 'INTERNO',
                icon: 'fa-shield-halved'
            }
        ];
        const metaList = (Array.isArray(projectsMeta) && projectsMeta.length) ? projectsMeta : defaultProjects;
        const metaById = {};
        metaList.forEach(p => { metaById[p.id] = p; });

        const grouped = new Map();
        metaList.forEach(p => grouped.set(p.id, []));
        defs.forEach(def => {
            const pid = def.project || 'Projeto_areas_irregulares';
            if (!grouped.has(pid)) grouped.set(pid, []);
            grouped.get(pid).push(def);
        });

        grouped.forEach((groupDefs, pid) => {
            if (!groupDefs.length) return;
            const meta = metaById[pid] || {
                id: pid,
                title: pid,
                subtitle: 'Camadas restritas para servidores',
                badge: 'INTERNO',
                icon: 'fa-user-shield'
            };
            const isZoneRev = pid === 'Projeto_Zoneamento_REVISAO';
            const isViarioRev = pid === 'Projeto_Viario_REVISAO';
            const isReviewGroup = isZoneRev || isViarioRev;
            const contentId = isZoneRev
                ? 'group-restrito-zoneamento'
                : (isViarioRev ? 'group-restrito-viario' : ('group-restrito-' + pid.toLowerCase().replace(/[^a-z0-9]+/g, '-')));

            const group = document.createElement('div');
            group.className = 'layer-group restricted-group ' + (isReviewGroup ? 'restricted-viario-group' : 'restricted-reurb-group');
            group.setAttribute('data-group-container', contentId);

            const iconClass = meta.icon === 'fa-road-circle-check' ? 'fa-road' : (meta.icon || 'fa-user-shield');
            const badgeClass = isReviewGroup ? 'badge-review' : 'badge-staff';

            group.innerHTML = `
                <div class="group-header" data-toggle="${esc(contentId)}">
                    <div class="group-header-left">
                        <i class="fa-solid ${esc(iconClass)} group-ico" style="color: ${isReviewGroup ? '#b45309' : '#15803d'};"></i>
                        <div>
                            <div class="group-title-text">${esc(meta.title)} <small class="${badgeClass}">${esc(meta.badge || 'INTERNO')}</small></div>
                            <div class="group-subtitle-text">${esc(meta.subtitle || '')}</div>
                        </div>
                    </div>
                    <div class="group-header-right">
                        <span class="group-count-pill" id="count-${esc(contentId)}">0/${groupDefs.length}</span>
                        <i class="fa-solid fa-chevron-right toggle-icon"></i>
                    </div>
                </div>
                <div class="group-content" id="${esc(contentId)}" style="display: none;"></div>`;

            const content = group.querySelector('.group-content');

            if (meta.notice) {
                const noticeEl = document.createElement('div');
                noticeEl.className = 'staff-review-notice';
                noticeEl.innerHTML = `<i class="fa-solid fa-clipboard-check"></i> <span>${esc(meta.notice)}</span>`;
                content.appendChild(noticeEl);
            }

            const buildLayerRow = (def) => {
                const item = document.createElement('div');
                item.className = 'layer-item';
                item.setAttribute('data-layer-row', def.id);
                const legendHtml = buildLineLegendHTML(def);
                const descHtml = def.desc ? `<span class="layer-desc-sub">${esc(def.desc)}</span>` : '';
                const zoomHintHtml = def.min_zoom
                    ? `<span class="layer-zoom-hint"><i class="fa-solid fa-eye"></i> Visível a partir do zoom ${def.min_zoom}</span>`
                    : '';
                const labelBtnHtml = def.supports_labels
                    ? `<button type="button" class="btn-label-layer" data-label-layer="${esc(def.id)}" title="Mostrar/ocultar rótulos dos nomes das vias"><i class="fa-solid fa-tag"></i></button>`
                    : '';
                const badgeInner = def.type === 'label' ? 'Aa' : '';

                item.innerHTML = `
                    <label class="layer-label" for="layer-${esc(def.id)}">
                        <span class="layer-badge" style="${buildBadgeStyle(def)}">${badgeInner}</span>
                        <div class="layer-text-wrap">
                            <span class="layer-name"><i class="fa-solid fa-lock lock-ico"></i> ${esc(def.title || def.id)}</span>
                            ${descHtml}
                            ${zoomHintHtml}
                            ${legendHtml}
                        </div>
                    </label>
                    <div class="layer-actions">
                        ${labelBtnHtml}
                        <button type="button" class="btn-zoom-layer" data-restrito-zoom="${esc(def.id)}" title="Ligar e enquadrar ${esc(def.title || def.id)}">
                            <i class="fa-solid fa-magnifying-glass-location"></i>
                        </button>
                        <label class="switch">
                            <input type="checkbox" id="layer-${esc(def.id)}">
                            <span class="slider"></span>
                        </label>
                    </div>`;
                return item;
            };

            if (Array.isArray(meta.subgroups) && meta.subgroups.length) {
                const subMap = new Map();
                meta.subgroups.forEach(sg => subMap.set(sg.id, { meta: sg, defs: [] }));
                const ungrouped = [];
                groupDefs.forEach(def => {
                    if (def.subgroup && subMap.has(def.subgroup)) subMap.get(def.subgroup).defs.push(def);
                    else ungrouped.push(def);
                });

                subMap.forEach(({ meta: sg, defs: sgDefs }) => {
                    if (!sgDefs.length) return;
                    const sgId = 'subgroup-' + sg.id.toLowerCase().replace(/[^a-z0-9]+/g, '-');
                    const openDef = sg.open_default === true;
                    const subEl = document.createElement('div');
                    subEl.className = 'restricted-subgroup';
                    subEl.setAttribute('data-group-container', sgId);
                    subEl.innerHTML = `
                        <div class="subgroup-header" data-toggle="${esc(sgId)}">
                            <div class="subgroup-header-left">
                                <i class="fa-solid ${esc(sg.icon || 'fa-folder-open')} subgroup-ico"></i>
                                <span class="subgroup-title">${esc(sg.title)}</span>
                            </div>
                            <div class="subgroup-header-right">
                                <span class="group-count-pill" id="count-${esc(sgId)}">0/${sgDefs.length}</span>
                                <i class="fa-solid fa-chevron-${openDef ? 'down' : 'right'} toggle-icon"></i>
                            </div>
                        </div>
                        <div class="subgroup-content" id="${esc(sgId)}" style="display: ${openDef ? 'block' : 'none'};"></div>`;
                    const subContent = subEl.querySelector('.subgroup-content');
                    sgDefs.forEach(def => subContent.appendChild(buildLayerRow(def)));
                    subEl.querySelector('.subgroup-header').addEventListener('click', () => {
                        const open = subContent.style.display !== 'none';
                        subContent.style.display = open ? 'none' : 'block';
                        subEl.querySelector('.toggle-icon').className = `fa-solid fa-chevron-${open ? 'right' : 'down'} toggle-icon`;
                    });
                    content.appendChild(subEl);
                });
                ungrouped.forEach(def => content.appendChild(buildLayerRow(def)));
            } else {
                groupDefs.forEach(def => content.appendChild(buildLayerRow(def)));
            }

            content.querySelectorAll('[data-restrito-zoom]').forEach(btn => {
                btn.addEventListener('click', async e => {
                    e.preventDefault();
                    e.stopPropagation();
                    const lid = btn.getAttribute('data-restrito-zoom');
                    const def = state.restrictedDefsById.get(lid);
                    const seq = state.restrictedLoadSeq;
                    let g = layersMap[lid];
                    if (!g && def) {
                        toast('Carregando camada interna...', 'info', 1800);
                        try {
                            g = await ensureRestrictedLayerLoaded(def, seq);
                        } catch (err) {
                            toast('Não foi possível carregar esta camada interna.', 'err');
                            return;
                        }
                    }
                    if (!g || seq !== state.restrictedLoadSeq) return;
                    const cb = $('layer-' + lid);
                    if (cb && !cb.checked) {
                        cb.checked = true;
                        cb.dispatchEvent(new Event('change'));
                    }
                    if (def && def.min_zoom) {
                        const targetZ = Math.max(map.getZoom(), def.min_zoom);
                        const c = (g.getBounds && g.getBounds().isValid() && map.getZoom() < 13)
                            ? g.getBounds().getCenter()
                            : map.getCenter();
                        map.setView(c, targetZ);
                        toast(`Camada ativada no zoom ${targetZ}!`, 'ok', 2000);
                    } else if (g && g.getBounds && g.getBounds().isValid()) {
                        map.fitBounds(g.getBounds(), { padding: [45, 45], maxZoom: 17 });
                        toast('Camada interna ativada e enquadrada no mapa!', 'ok', 2000);
                    }
                });
            });

            content.querySelectorAll('.btn-label-layer').forEach(btn => {
                btn.addEventListener('click', async e => {
                    e.preventDefault();
                    e.stopPropagation();
                    const lid = btn.getAttribute('data-label-layer');
                    const def = state.restrictedDefsById.get(lid);
                    const seq = state.restrictedLoadSeq;
                    if (!layersMap[lid] && def) {
                        toast('Carregando rótulos da camada...', 'info', 1800);
                        try {
                            await ensureRestrictedLayerLoaded(def, seq);
                        } catch (err) {
                            toast('Não foi possível carregar esta camada interna.', 'err');
                            return;
                        }
                    }
                    if (seq !== state.restrictedLoadSeq) return;
                    if (window.toggleViarioLayerLabels) window.toggleViarioLayerLabels(lid);
                });
            });

            group.querySelector('.group-header').addEventListener('click', () => {
                const open = content.style.display !== 'none';
                content.style.display = open ? 'none' : 'block';
                group.querySelector('.toggle-icon').className = `fa-solid fa-chevron-${open ? 'right' : 'down'} toggle-icon`;
            });

            wrapper.appendChild(group);
        });

        // Aglutina o grupo Loteamentos/Planta (Em Revisão) logo após Zoneamento R02 e Malha Viária Revisada (iniciando minimizado)
        const plantasCard = $('group-plantas-card');
        if (plantasCard) {
            const plantasContent = $('group-plantas');
            const plantasIcon = plantasCard.querySelector('.group-header .toggle-icon');
            const hasCheckedPlanta = !!(plantasContent && plantasContent.querySelector('input[type="checkbox"]:checked'));
            if (plantasContent && !hasCheckedPlanta) {
                plantasContent.style.display = 'none';
                if (plantasIcon) plantasIcon.className = 'fa-solid fa-chevron-right toggle-icon';
            }
            const viarioEl = wrapper.querySelector('[data-group-container="group-restrito-viario"]');
            const reurbEl = wrapper.querySelector('.restricted-reurb-group');
            if (viarioEl && viarioEl.nextSibling) wrapper.insertBefore(plantasCard, viarioEl.nextSibling);
            else if (reurbEl) wrapper.insertBefore(plantasCard, reurbEl);
            else wrapper.appendChild(plantasCard);
        }

        if (unlockedContainer) {
            unlockedContainer.appendChild(wrapper);
        } else {
            const firstGroup = targetHost.querySelector('.layer-group');
            if (firstGroup) firstGroup.parentNode.insertBefore(wrapper, firstGroup);
            else targetHost.appendChild(wrapper);
        }
        state.restrictedGroupEl = wrapper;
    }

    async function fetchMergedRestrictedManifest() {
        const localPromise = fetch(`data/restrito/${GeoAuth.manifest}`, { cache: 'no-cache' })
            .then(r => (r.ok ? r.json() : null))
            .catch(() => null);
        const remotePromise = GeoAuth.fetchJSON(GeoAuth.manifest, { preferLocal: false, timeoutMs: 3500 })
            .catch(() => null);

        const localManifest = await localPromise;
        let remoteManifest = null;
        if (localManifest) {
            remoteManifest = await Promise.race([
                remotePromise,
                new Promise(resolve => setTimeout(() => resolve(null), 150))
            ]);
        } else {
            remoteManifest = await remotePromise;
        }

        const mergedLayers = [];
        const seenIds = new Set();
        const localManagedProjects = new Set(
            (localManifest && Array.isArray(localManifest.projects) ? localManifest.projects.map(p => p.id) : [])
                .filter(pid => pid === 'Projeto_Viario_REVISAO' || pid === 'Projeto_Zoneamento_REVISAO')
        );
        // Prioriza ordem e definições atualizadas do repositório local, preservando camadas extras do bucket fora dos projetos gerenciados localmente
        [localManifest, remoteManifest].forEach((m, mIdx) => {
            if (!m || !Array.isArray(m.layers)) return;
            m.layers.forEach(l => {
                if (mIdx > 0 && l && l.project && localManagedProjects.has(l.project)) return;
                if (l && l.id && !seenIds.has(l.id)) {
                    seenIds.add(l.id);
                    mergedLayers.push(l);
                }
            });
        });

        const projects = (localManifest && Array.isArray(localManifest.projects))
            ? localManifest.projects
            : (remoteManifest && Array.isArray(remoteManifest.projects) ? remoteManifest.projects : null);

        return { layers: mergedLayers, projects };
    }

    /* ---------- Visibilidade por escala (equivalente à "visibilidade dependente de escala" do QGIS) ---------- */
    function updateZoomHint(def) {
        const row = document.querySelector(`[data-layer-row="${def.id}"]`);
        if (!row) return;
        const hint = row.querySelector('.layer-zoom-hint');
        if (!hint) return;
        const active = state.restrictedActive.has(def.id);
        const below = !!(def.min_zoom && window.map && map.getZoom() < def.min_zoom);
        hint.classList.toggle('waiting', active && below);
        hint.innerHTML = (active && below)
            ? `<i class="fa-solid fa-magnifying-glass-plus"></i> Aproxime o mapa (zoom ≥ ${def.min_zoom}) para exibir`
            : `<i class="fa-solid fa-eye"></i> Visível a partir do zoom ${def.min_zoom}`;
    }

    function syncRestrictedZoomVisibility(onlyId, fromToggle) {
        if (!window.map) return;
        const z = map.getZoom();
        state.restrictedActive.forEach(id => {
            if (onlyId && id !== onlyId) return;
            const def = state.restrictedDefsById.get(id);
            const g = layersMap[id];
            if (!def || !g) return;
            const show = !def.min_zoom || z >= def.min_zoom;
            if (show && !map.hasLayer(g)) g.addTo(map);
            else if (!show && map.hasLayer(g)) map.removeLayer(g);
            if (def.min_zoom) {
                updateZoomHint(def);
                if (fromToggle && !show) toast(`"${def.title}" será exibida ao aproximar o mapa (zoom ≥ ${def.min_zoom}).`, 'info', 3200);
            }
        });
        if (!state.restrictedZoomHooked) {
            state.restrictedZoomHooked = true;
            map.on('zoomend', () => syncRestrictedZoomVisibility());
        }
    }

    function normalizeLabelAngle(angle) {
        let rot = (Number(angle) || 0) % 360; // Ângulo horário em graus (0° = Leste, + = horário / CSS rotate)
        if (rot > 180) rot -= 360;
        if (rot < -180) rot += 360;
        // Garante leitura sempre da esquerda para a direita (nunca de cabeça para baixo)
        if (rot > 90) rot -= 180;
        else if (rot < -90) rot += 180;
        return Math.round(rot * 10) / 10;
    }

    function buildPointLabelIcon(text, angle, def, fontSizeOverride) {
        const rot = normalizeLabelAngle(angle);
        const size = fontSizeOverride || def.label_size || 11;
        const color = def.label_color || '#0f172a';
        const halo = def.label_halo || '#ffffff';
        const strokeW = size >= 12 ? 3.0 : 2.7;
        return L.divIcon({
            className: 'r02-street-label',
            html: `<span style="transform:translate(-50%,-50%) rotate(${rot}deg);font-size:${size}px;color:${color};-webkit-text-stroke:${strokeW}px ${halo};">${esc(text)}</span>`,
            iconSize: [0, 0],
            iconAnchor: [0, 0]
        });
    }

    function obbLabelOverlap(a, b) {
        const dx = b.x - a.x, dy = b.y - a.y;
        const maxR = a.r + b.r;
        if (dx * dx + dy * dy >= maxR * maxR) return false;
        let t = Math.abs(dx * a.cos + dy * a.sin);
        let rb = b.hw * Math.abs(a.cos * b.cos + a.sin * b.sin) + b.hh * Math.abs(-a.cos * b.sin + a.sin * b.cos);
        if (t > a.hw + rb) return false;
        t = Math.abs(-dx * a.sin + dy * a.cos);
        rb = b.hw * Math.abs(-a.sin * b.cos + a.cos * b.sin) + b.hh * Math.abs(a.sin * b.sin + a.cos * b.cos);
        if (t > a.hh + rb) return false;
        t = Math.abs(dx * b.cos + dy * b.sin);
        let ra = a.hw * Math.abs(b.cos * a.cos + b.sin * a.sin) + a.hh * Math.abs(-b.cos * a.sin + b.sin * a.cos);
        if (t > ra + b.hw) return false;
        t = Math.abs(-dx * b.sin + dy * b.cos);
        ra = a.hw * Math.abs(-b.sin * a.cos + b.cos * a.sin) + a.hh * Math.abs(b.sin * a.sin + b.cos * a.cos);
        if (t > ra + b.hh) return false;
        return true;
    }

    function buildMarkerIcon(def) {
        const c = def.color || '#139b48';
        const s = def.marker_size || 12;
        const shape = def.marker_shape || 'circle';
        const svg = shape === 'triangle'
            ? `<svg width="${s}" height="${s}" viewBox="0 0 12 12"><polygon points="6,1 11.2,10.6 0.8,10.6" fill="${c}" stroke="#ffffff" stroke-width="1.2" stroke-linejoin="round"/></svg>`
            : `<svg width="${s}" height="${s}" viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.6" fill="${c}" stroke="#ffffff" stroke-width="1.2"/></svg>`;
        return L.divIcon({ className: 'r02-point-marker', html: svg, iconSize: [s, s], iconAnchor: [s / 2, s / 2] });
    }

    function buildRestrictedLayerFromData(def, data) {
        let group;
        if (def.type === 'label') {
            // Rótulos de logradouros (pontos alinhados ao eixo da via com ângulo horário normalizado + recorte por viewport + anticolisão OBB)
            const labelField = def.label_field || 'nome_logradouro';
            const angleField = def.angle_field || 'angulo_rotacao';
            const color = def.label_color || '#0f172a';
            const halo = def.label_halo || '#ffffff';
            group = L.layerGroup();
            const items = [];
            (data.features || []).forEach(f => {
                if (!f || !f.geometry || f.geometry.type !== 'Point') return;
                const p = f.properties || {};
                const txt = String(p[labelField] || '').trim();
                if (!txt || txt === 'NULL' || txt === '-' || /^(RUA|AV\.?|AVENIDA|TRAV\.?|TRAVESSA)$/i.test(txt)) return;
                const [lng, lat] = f.geometry.coordinates;
                const rot = normalizeLabelAngle(p[angleField]);
                const isMajor = /^(AVENIDA|AV\b|RODOVIA|ROD\b|ESTRADA|PR-\d+)/i.test(txt);
                items.push({ feature: f, lat, lng, text: txt, rawAngle: p[angleField], rot, isMajor });
            });
            items.sort((a, b) => (a.isMajor !== b.isMajor ? (a.isMajor ? -1 : 1) : b.text.length - a.text.length));
            group._r02LabelItems = items;
            group._r02LayerDef = def;

            const renderVisibleLabels = () => {
                if (!window.map || !map.hasLayer(group)) return;
                group.clearLayers();
                const z = map.getZoom();
                if (def.min_zoom && z < def.min_zoom) return;
                const bounds = map.getBounds().pad(0.08);
                const fontSize = z >= 19 ? 13 : (z >= 18 ? 12 : (z >= 17 ? 11 : 10));
                const dedupeDistSq = (z >= 19 ? 120 : (z >= 18 ? 135 : 165)) ** 2;
                const placedBoxes = [];
                const placedByName = {};

                for (let i = 0; i < items.length; i++) {
                    const it = items[i];
                    if (!bounds.contains([it.lat, it.lng])) continue;
                    const pt = map.latLngToContainerPoint([it.lat, it.lng]);

                    const exList = placedByName[it.text];
                    if (exList && exList.some(e => ((e.x - pt.x) ** 2 + (e.y - pt.y) ** 2) < dedupeDistSq)) continue;

                    const rad = it.rot * Math.PI / 180;
                    const hw = (it.text.length * fontSize * 0.58 + 8) * 0.5;
                    const hh = (fontSize + 4) * 0.5;
                    const obb = { x: pt.x, y: pt.y, hw, hh, cos: Math.cos(rad), sin: Math.sin(rad), r: Math.hypot(hw, hh) };
                    let hit = false;
                    for (let k = 0; k < placedBoxes.length; k++) {
                        if (obbLabelOverlap(obb, placedBoxes[k])) { hit = true; break; }
                    }
                    if (hit) continue;

                    placedBoxes.push(obb);
                    if (!placedByName[it.text]) placedByName[it.text] = [];
                    placedByName[it.text].push({ x: pt.x, y: pt.y });

                    const mk = L.marker([it.lat, it.lng], {
                        icon: buildPointLabelIcon(it.text, it.rawAngle, def, fontSize),
                        interactive: false,
                        keyboard: false
                    });
                    mk.feature = it.feature;
                    mk.layerDef = def;
                    mk._labelMeta = { text: it.text, angle: it.rot, yOffset: 0, fontSize, fillColor: color, strokeColor: halo };
                    group.addLayer(mk);
                }
            };

            group.on('add', () => {
                renderVisibleLabels();
                if (window.map) map.on('moveend zoomend', renderVisibleLabels);
            });
            group.on('remove', () => {
                if (window.map) map.off('moveend zoomend', renderVisibleLabels);
                group.clearLayers();
            });
        } else if (def.type === 'point') {
            const icon = buildMarkerIcon(def);
            group = L.geoJSON(data, {
                pointToLayer: (feature, latlng) => L.marker(latlng, { icon, keyboard: false }),
                onEachFeature: (feature, layer) => {
                    layer.layerDef = def;
                    const p = feature.properties || {};
                    const rows = Object.entries(p)
                        .filter(([, v]) => v !== null && v !== '')
                        .map(([k, v]) => `<div><b>${esc(k)}:</b> ${esc(typeof v === 'number' ? v.toLocaleString('pt-BR', { maximumFractionDigits: 3 }) : v)}</div>`)
                        .join('');
                    layer.bindTooltip(`<i class="fa-solid fa-lock"></i> <b>${esc(featureName(p, def))}</b>`, { direction: 'top', offset: [0, -6] });
                    layer.bindPopup(`<div style="font-size:12px;min-width:180px;"><b style="color:#0d3b66;">${esc(def.title)}</b><hr style="margin:4px 0;">${rows}</div>`);
                }
            });
        } else if (def.type === 'line') {
            const lineRenderer = window.viarioCanvasRenderer || L.canvas({ padding: 0.5, tolerance: 8 });
            const isInteractive = def.interactive !== false;
            group = L.geoJSON(data, {
                renderer: lineRenderer,
                interactive: isInteractive,
                filter: feature => feature && feature.geometry && (feature.geometry.type === 'LineString' || feature.geometry.type === 'MultiLineString'),
                style: feature => (window.getLineFeatureStyle ? window.getLineFeatureStyle(feature, def) : genericStyle(def)),
                onEachFeature: isInteractive ? (feature, layer) => {
                    layer.layerDef = def;
                    setupFeatureInteractions(feature, layer, def);
                } : undefined
            });

            // Contorno escuro (casing) abaixo das linhas revisadas para máximo contraste sobre satélite/ortofoto
            if (def.casing && window.viarioCasingRenderer) {
                const casingLayer = L.geoJSON(data, {
                    renderer: window.viarioCasingRenderer,
                    interactive: false,
                    filter: feature => feature && feature.geometry && (feature.geometry.type === 'LineString' || feature.geometry.type === 'MultiLineString'),
                    style: feature => getCasingStyle(feature, def)
                });
                state.restrictedCasingLayers.set(def.id, casingLayer);
                group.on('add', () => { if (map && !map.hasLayer(casingLayer)) casingLayer.addTo(map); });
                group.on('remove', () => { if (map && map.hasLayer(casingLayer)) map.removeLayer(casingLayer); });
            }

            if (def.supports_labels && window.registerViarioIndex) {
                window.registerViarioIndex(def.id, 'restrito:' + def.file, data);
            }
        } else {
            const isInteractive = def.interactive !== false;
            const polyRenderer = (def.is_zoneamento || !isInteractive || (data && data.features && data.features.length > 300))
                ? L.canvas({ padding: 0.5 })
                : undefined;
            group = L.geoJSON(data, {
                ...(polyRenderer ? { renderer: polyRenderer } : {}),
                interactive: isInteractive,
                style: feature => getRestrictedPolygonStyle(feature, def),
                onEachFeature: isInteractive ? (feature, layer) => {
                    layer.layerDef = def;
                    if (!def.skip_tooltip) {
                        const p = feature.properties || {};
                        const areaTxt = p.area_km2 != null
                            ? ` · ${Number(p.area_km2).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 3 })} km²`
                            : (p.area_m2 ? ` · ${Number(p.area_m2).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} m² (${Number(p.area_ha || (p.area_m2 / 10000)).toLocaleString('pt-BR', { maximumFractionDigits: 2 })} ha)` : '');
                        const macroTxt = (def.is_zoneamento && p.macrozona)
                            ? ` <span style="opacity:.85;">(${esc(p.macrozona)})</span>`
                            : ((p.esfera && p.grupo) ? ` <span style="opacity:.85;">(${esc(p.esfera)} · ${esc(p.grupo)})</span>` : '');
                        layer.bindTooltip(`<i class="fa-solid fa-lock"></i> <b>${esc(featureName(p, def))}</b>${macroTxt}${areaTxt}`, { sticky: true });
                    }
                    setupFeatureInteractions(feature, layer, def);
                } : undefined
            });
        }

        layersMap[def.id] = group;
        state.restrictedIds.add(def.id);
        return group;
    }

    async function ensureRestrictedLayerLoaded(def, seq) {
        if (!def) return null;
        if (layersMap[def.id]) return layersMap[def.id];
        if (state.restrictedLayerPromises.has(def.id)) {
            return await state.restrictedLayerPromises.get(def.id);
        }

        const p = (async () => {
            if (!def.file) return layersMap[def.id] || null;
            if (!state.restrictedFilePromises.has(def.file)) {
                const preferLocal = /^(viario_rev_|zon_rev_)/i.test(def.file);
                const fp = GeoAuth.fetchJSON(def.file, { preferLocal }).catch(err => {
                    state.restrictedFilePromises.delete(def.file);
                    throw err;
                });
                state.restrictedFilePromises.set(def.file, fp);
            }
            const data = await state.restrictedFilePromises.get(def.file);
            if (seq !== state.restrictedLoadSeq || !GeoAuth.isStaff()) return null;
            const group = buildRestrictedLayerFromData(def, data);
            if (typeof fillLayerSelect === 'function') fillLayerSelect();
            return group;
        })().finally(() => {
            state.restrictedLayerPromises.delete(def.id);
        });

        state.restrictedLayerPromises.set(def.id, p);
        return await p;
    }

    async function loadRestricted() {
        const seq = ++state.restrictedLoadSeq;
        unloadRestricted(true);
        syncStaffSectionVisibility();
        if (!GeoAuth.isStaff()) return;

        // Exibe estado visual imediato dentro da seção Servidores Internos enquanto o manifesto é lido
        const unlockedContainer = $('staff-internal-groups');
        if (unlockedContainer) {
            unlockedContainer.innerHTML = `
                <div class="staff-unlocked-wrapper">
                    <div class="staff-section-banner">
                        <div class="staff-section-banner-left">
                            <i class="fa-solid fa-user-shield"></i>
                            <div>
                                <div class="staff-section-banner-title">Servidores Internos</div>
                                <div class="staff-section-banner-sub">${esc(GeoAuth.email())}</div>
                            </div>
                        </div>
                        <span class="badge-staff">ATIVO</span>
                    </div>
                    <div class="staff-review-notice">
                        <i class="fa-solid fa-spinner fa-spin"></i>
                        <span>Carregando projetos internos e camadas da Malha Viária Revisada...</span>
                    </div>
                </div>`;
        }

        const allDefs = [];
        let bucketDefs = [];
        let projectsMeta = null;

        // 1. Ler manifesto restrito (imediato via local + remoto em paralelo)
        try {
            const manifest = await fetchMergedRestrictedManifest();
            if (seq !== state.restrictedLoadSeq || !GeoAuth.isStaff()) return;
            projectsMeta = manifest.projects;
            bucketDefs = (manifest.layers || []).map(d => Object.assign({}, d, { id: 'restrito_' + d.id }));
            bucketDefs.forEach(def => {
                state.restrictedDefsById.set(def.id, def);
                allDefs.push(def);
            });
        } catch (e) { console.warn('Erro ao ler manifesto restrito:', e); }

        if (seq !== state.restrictedLoadSeq || !GeoAuth.isStaff()) return;

        // 2. Camada técnica interna automática para servidores (alocada no grupo REURB/Internas)
        const techDef = buildTechnicalCentroidsLayer();
        techDef.project = 'Projeto_areas_irregulares';
        state.restrictedDefsById.set(techDef.id, techDef);
        allDefs.push(techDef);

        // 3. Renderizar imediatamente os grupos e checkboxes na barra lateral (sem aguardar download dos 5,6 MB)
        buildRestrictedGroup(allDefs, projectsMeta);

        allDefs.forEach(def => {
            const cb = $('layer-' + def.id);
            if (!cb) return;

            cb.addEventListener('change', async () => {
                if (cb.checked) {
                    let g = layersMap[def.id];
                    if (!g && def.file) {
                        toast(`Carregando "${def.title || def.id}"...`, 'info', 1800);
                        try {
                            g = await ensureRestrictedLayerLoaded(def, seq);
                        } catch (err) {
                            console.warn('Camada restrita ausente:', def.id, err);
                            cb.checked = false;
                            toast('Não foi possível carregar esta camada interna.', 'err');
                            if (window.updateLayerCounters) window.updateLayerCounters();
                            return;
                        }
                    }
                    if (!g || !cb.checked || seq !== state.restrictedLoadSeq || !GeoAuth.isStaff()) return;
                    state.restrictedActive.add(def.id);
                    syncRestrictedZoomVisibility(def.id, true);
                    if (def.type === 'line' && window.updateViarioLabels) window.updateViarioLabels();
                } else {
                    state.restrictedActive.delete(def.id);
                    const g = layersMap[def.id];
                    if (g) map.removeLayer(g);
                    updateZoomHint(def);
                    if (def.type === 'line' && window.viarioLabelsEnabledMap) {
                        window.viarioLabelsEnabledMap[def.id] = false;
                        if (window.syncViarioLabelButtons) window.syncViarioLabelButtons();
                        if (window.updateViarioLabels) window.updateViarioLabels();
                    }
                }
                if (window.updateLayerCounters) window.updateLayerCounters();
            });

            if (def.visible_default) {
                cb.checked = true;
                cb.dispatchEvent(new Event('change'));
            }
        });

        if (typeof fillLayerSelect === 'function') fillLayerSelect();
        if (window.updateLayerCounters) window.updateLayerCounters();

        // 4. Pré-carregar em segundo plano (primeiro arquivos leves, depois arquivos maiores).
        //    Camadas cadastrais muito densas (def.lazy: lotes, edificações, divisas, piscinas...) carregam somente sob demanda.
        const preloadDefs = bucketDefs.filter(d => !d.lazy);
        const lightDefs = preloadDefs.filter(d => !/infraestrutura|eixos_base|r02_zoneamento|r02_quadras/i.test(d.file || ''));
        const heavyDefs = preloadDefs.filter(d => /infraestrutura|eixos_base|r02_zoneamento|r02_quadras/i.test(d.file || ''));
        Promise.allSettled(lightDefs.map(d => ensureRestrictedLayerLoaded(d, seq).catch(e => console.warn('Camada restrita ausente:', d.id, e))));
        setTimeout(() => {
            if (seq === state.restrictedLoadSeq && GeoAuth.isStaff()) {
                Promise.allSettled(heavyDefs.map(d => ensureRestrictedLayerLoaded(d, seq).catch(e => console.warn('Camada restrita ausente:', d.id, e))));
            }
        }, 800);
    }

    function unloadRestricted(keepSeq) {
        if (!keepSeq) state.restrictedLoadSeq++;
        state.restrictedCasingLayers.forEach(cl => {
            if (cl && map && map.hasLayer(cl)) map.removeLayer(cl);
            if (cl && cl.clearLayers) cl.clearLayers();
        });
        state.restrictedCasingLayers.clear();
        state.restrictedIds.forEach(id => {
            const g = layersMap[id];
            if (g) { map.removeLayer(g); if (g.clearLayers) g.clearLayers(); }
            delete layersMap[id];
            if (window.viarioLabelsEnabledMap) delete window.viarioLabelsEnabledMap[id];
            if (window.viarioIndexMap) delete window.viarioIndexMap[id];
        });
        if (typeof activeHighlight !== 'undefined' && activeHighlight && activeHighlight.layerDef && state.restrictedIds.has(activeHighlight.layerDef.id)) activeHighlight = null;
        state.restrictedIds.clear();
        state.restrictedActive.clear();
        state.restrictedDefsById.clear();
        state.restrictedFilePromises.clear();
        state.restrictedLayerPromises.clear();
        // Preserva o card de Loteamentos/Planta no host oculto antes de limpar o wrapper (desligando camadas ao sair)
        const plantasCard = $('group-plantas-card');
        const plantasHost = $('staff-plantas-host');
        if (plantasCard && plantasHost) {
            if (!keepSeq) {
                plantasCard.querySelectorAll('input[type="checkbox"]:checked').forEach(cb => {
                    cb.checked = false;
                    cb.dispatchEvent(new Event('change'));
                });
            }
            plantasHost.appendChild(plantasCard);
        }
        if (state.restrictedGroupEl) { state.restrictedGroupEl.remove(); state.restrictedGroupEl = null; }
        const unlockedContainer = $('staff-internal-groups');
        if (unlockedContainer) unlockedContainer.innerHTML = '';
        syncStaffSectionVisibility();
        if (window.updateViarioLabels) window.updateViarioLabels();
        if (typeof fillLayerSelect === 'function') fillLayerSelect();
        if (window.updateLayerCounters) window.updateLayerCounters();
        const d = $('info-details');
        if (d && state.lastDetail && state.lastDetail.restricted) {
            d.style.display = 'none';
            const ph = $('info-placeholder');
            if (ph) ph.style.display = 'block';
        }
        if (state.lastDetail && !state.lastDetail.restricted) {
            displayFeatureDetails(state.lastDetail.feature, state.lastDetail.layerDef, state.lastDetail.latlng);
        }
    }

    function onAuthChange(isStaff) {
        if (isStaff) {
            toast(`Modo Servidor ativado (${GeoAuth.email()}). Dados técnicos e camadas internas liberados.`, 'ok', 4500);
            syncStaffSectionVisibility();
            loadRestricted();
            if (state.lastDetail) {
                displayFeatureDetails(state.lastDetail.feature, state.lastDetail.layerDef, state.lastDetail.latlng);
            }
        } else {
            unloadRestricted();
            toast('Modo Acesso Público ativado (visualização de cidadão).', 'info', 3500);
        }
        const s = $('adv-q'); if (s && s.value) runSearch();
    }

    /* ---------- DETALHES: ANÁLISE DE INCIDÊNCIA NO LOTE (MÚLTIPLOS ZONEAMENTOS / APP) + SOBREPOSIÇÕES + FICHA ---------- */
    function isLotFeature(layerDef) {
        if (!layerDef) return false;
        return layerDef.type === 'planta' || layerDef.id === 'restrito_zon_rev_r02_lotes' || layerDef.id === 'edificacoes_lotes';
    }

    function asLotPolygonGeom(geom) {
        if (!geom || !geom.coordinates) return null;
        if (geom.type === 'Polygon' || geom.type === 'MultiPolygon') return geom;
        const closeRing = (pts) => {
            if (!Array.isArray(pts) || pts.length < 3) return null;
            const ring = pts.map(pt => [pt[0], pt[1]]);
            const first = ring[0], last = ring[ring.length - 1];
            if (Math.hypot(first[0] - last[0], first[1] - last[1]) > 1e-7) {
                ring.push([first[0], first[1]]);
            }
            return ring.length >= 4 ? ring : null;
        };
        if (geom.type === 'LineString') {
            const ring = closeRing(geom.coordinates);
            return ring ? { type: 'Polygon', coordinates: [ring] } : null;
        }
        if (geom.type === 'MultiLineString') {
            const polys = [];
            geom.coordinates.forEach(part => {
                const ring = closeRing(part);
                if (ring) polys.push([ring]);
            });
            return polys.length ? { type: 'MultiPolygon', coordinates: polys } : null;
        }
        return null;
    }

    function geomBBox(g) {
        let minLng = Infinity, minLat = Infinity, maxLng = -Infinity, maxLat = -Infinity;
        const walk = (arr) => {
            if (!Array.isArray(arr) || !arr.length) return;
            if (typeof arr[0] === 'number') {
                if (arr[0] < minLng) minLng = arr[0];
                if (arr[0] > maxLng) maxLng = arr[0];
                if (arr[1] < minLat) minLat = arr[1];
                if (arr[1] > maxLat) maxLat = arr[1];
            } else {
                for (let i = 0; i < arr.length; i++) walk(arr[i]);
            }
        };
        if (g && g.coordinates) walk(g.coordinates);
        return isFinite(minLng) ? [minLng, minLat, maxLng, maxLat] : null;
    }

    function bboxIntersects(a, b) {
        return !(a[2] < b[0] || a[0] > b[2] || a[3] < b[1] || a[1] > b[3]);
    }

    function sampleLotInterior(lotGeom, bbox) {
        const [minLng, minLat, maxLng, maxLat] = bbox;
        const dx = maxLng - minLng;
        const dy = maxLat - minLat;
        if (dx <= 0 || dy <= 0) return [];
        const runGrid = (n) => {
            const pts = [];
            for (let i = 0; i < n; i++) {
                const lat = minLat + ((i + 0.5) / n) * dy;
                for (let j = 0; j < n; j++) {
                    const lng = minLng + ((j + 0.5) / n) * dx;
                    if (pointInGeom(lat, lng, lotGeom)) pts.push([lat, lng]);
                }
            }
            return pts;
        };
        let pts = runGrid(28);
        if (pts.length < 40) pts = runGrid(48);
        if (!pts.length) pts.push([(minLat + maxLat) / 2, (minLng + maxLng) / 2]);
        return pts;
    }

    function lotBoundarySamples(lotGeom) {
        const pts = [];
        const polys = lotGeom.type === 'Polygon' ? [lotGeom.coordinates]
            : (lotGeom.type === 'MultiPolygon' ? lotGeom.coordinates : []);
        polys.forEach(poly => {
            const ring = poly[0] || [];
            for (let i = 0; i < ring.length; i++) {
                const a = ring[i];
                if (!a || a.length < 2) continue;
                pts.push([a[1], a[0]]);
                const b = ring[(i + 1) % ring.length];
                if (b && b.length >= 2) pts.push([(a[1] + b[1]) / 2, (a[0] + b[0]) / 2]);
            }
        });
        return pts;
    }

    function resolveZoneColor(name, layerId) {
        if (typeof ZONE_CONFIG !== 'undefined' && ZONE_CONFIG[name] && ZONE_CONFIG[name].color) {
            return ZONE_CONFIG[name].color;
        }
        const def = state.restrictedDefsById.get(layerId);
        if (def && Array.isArray(def.categories)) {
            const cat = def.categories.find(c => c.value === name || c.label === name);
            if (cat && cat.color) return cat.color;
        }
        if (/app|preserva|drenagem/i.test(name)) return '#0a9396';
        if (/parque|conserva/i.test(name)) return '#15803d';
        if (/amortecimento/i.test(name)) return '#33a02c';
        return '#64748b';
    }

    function measureLayerOverlapOnLot(layerIds, interiorPts, boundaryPts, lotBBox, lotAreaM2, defaultLabel) {
        const total = interiorPts.length;
        if (!total) return [];
        const candidates = [];
        layerIds.forEach(lid => {
            const grp = layersMap[lid];
            if (!grp || !grp.eachLayer) return;
            grp.eachLayer(l => {
                if (!l.feature || !l.feature.geometry) return;
                let b = null;
                if (l.getBounds && l.getBounds().isValid()) {
                    const lb = l.getBounds();
                    b = [lb.getWest(), lb.getSouth(), lb.getEast(), lb.getNorth()];
                } else {
                    b = geomBBox(l.feature.geometry);
                }
                if (!b || !bboxIntersects(lotBBox, b)) return;
                const p = l.feature.properties || {};
                const nm = String(p.Layer || p.nome || p.classe || defaultLabel || (l.layerDef && l.layerDef.title) || lid).trim();
                candidates.push({ lid, name: nm, geom: l.feature.geometry, bbox: b });
            });
        });
        if (!candidates.length) return [];

        const counts = new Map();
        const touched = new Set();
        const colorByName = new Map();

        candidates.forEach(c => {
            if (!colorByName.has(c.name)) colorByName.set(c.name, resolveZoneColor(c.name, c.lid));
        });

        for (let i = 0; i < total; i++) {
            const [lat, lng] = interiorPts[i];
            const hitNames = new Set();
            for (let k = 0; k < candidates.length; k++) {
                const c = candidates[k];
                if (lng < c.bbox[0] || lng > c.bbox[2] || lat < c.bbox[1] || lat > c.bbox[3]) continue;
                if (pointInGeom(lat, lng, c.geom)) hitNames.add(c.name);
            }
            hitNames.forEach(nm => counts.set(nm, (counts.get(nm) || 0) + 1));
        }

        // Verifica também vértices/bordas do lote para detectar faixas muito estreitas (< 1%)
        for (let i = 0; i < boundaryPts.length; i++) {
            const [lat, lng] = boundaryPts[i];
            for (let k = 0; k < candidates.length; k++) {
                const c = candidates[k];
                if (lng < c.bbox[0] || lng > c.bbox[2] || lat < c.bbox[1] || lat > c.bbox[3]) continue;
                if (pointInGeom(lat, lng, c.geom)) touched.add(c.name);
            }
        }

        const out = [];
        counts.forEach((hits, name) => {
            const frac = hits / total;
            const pct = Math.round(frac * 1000) / 10;
            if (pct >= 0.3) {
                out.push({
                    name,
                    pct,
                    areaM2: lotAreaM2 * frac,
                    color: colorByName.get(name) || '#64748b',
                    sliver: false
                });
            }
        });
        touched.forEach(name => {
            if (!counts.has(name) && !out.some(o => o.name === name)) {
                out.push({
                    name,
                    pct: 0.2,
                    areaM2: lotAreaM2 * 0.002,
                    color: colorByName.get(name) || '#64748b',
                    sliver: true
                });
            }
        });

        out.sort((a, b) => b.pct - a.pct);
        return out;
    }

    function analyzeLotIncidence(feature) {
        if (!feature || !feature.geometry) return null;
        const polyGeom = asLotPolygonGeom(feature.geometry);
        if (!polyGeom) return null;
        const lotBBox = geomBBox(polyGeom);
        if (!lotBBox) return null;
        const lotAreaM2 = calculateApproxArea(polyGeom);
        const interiorPts = sampleLotInterior(polyGeom, lotBBox);
        const boundaryPts = lotBoundarySamples(polyGeom);
        const staff = !!(window.GeoAuth && GeoAuth.isStaff());

        const zonesVig = measureLayerOverlapOnLot(['zoneamento_corrigido'], interiorPts, boundaryPts, lotBBox, lotAreaM2, 'Zoneamento Vigente');
        const presPub = measureLayerOverlapOnLot(['area_de_preservacao'], interiorPts, boundaryPts, lotBBox, lotAreaM2, 'Área de Preservação / Drenagem');
        const envExtra = measureLayerOverlapOnLot(
            staff
                ? ['restrito_zon_rev_r02_uc', 'restrito_zon_rev_r02_parques', 'zona_de_amortecimento']
                : ['parque_saint_hilaire', 'parque_estadual_riodaonca', 'parque_municipal_morrodoboi', 'parque_municipal_praiagrande', 'parque_municipal_sambaqui', 'parque_municipal_sertaozinho', 'parque_municipal_tabuleiro', 'zona_de_amortecimento'],
            interiorPts, boundaryPts, lotBBox, lotAreaM2, 'Restrição Ambiental'
        );

        let zonesR02 = [];
        let appR02 = [];
        let r02Pending = false;
        if (staff) {
            if (layersMap['restrito_zon_rev_r02_zoneamento']) {
                zonesR02 = measureLayerOverlapOnLot(['restrito_zon_rev_r02_zoneamento'], interiorPts, boundaryPts, lotBBox, lotAreaM2, 'Zoneamento R02');
            } else if (state.restrictedDefsById.has('restrito_zon_rev_r02_zoneamento')) {
                r02Pending = true;
            }
            if (layersMap['restrito_zon_rev_r02_app']) {
                appR02 = measureLayerOverlapOnLot(['restrito_zon_rev_r02_app'], interiorPts, boundaryPts, lotBBox, lotAreaM2, 'APP — Área de Preservação Permanente');
            } else if (state.restrictedDefsById.has('restrito_zon_rev_r02_app')) {
                r02Pending = true;
            }
        }

        // Base principal para o alerta: se servidor e R02 disponível, usa R02 + APP R02; caso contrário Vigente + Preservação
        const useR02 = staff && (zonesR02.length > 0 || appR02.length > 0);
        const primaryZones = useR02 ? zonesR02 : zonesVig;
        const primaryApps = useR02 ? (appR02.length ? appR02 : presPub) : presPub;
        const significantZones = primaryZones.filter(z => !z.sliver && z.pct >= 1.0);
        const hasAnyApp = primaryApps.length > 0;
        const appTotalPct = Math.min(100, Math.round(primaryApps.reduce((s, a) => s + a.pct, 0) * 10) / 10);
        const isMultiZone = significantZones.length > 1;
        const isPartialAppAndZone = hasAnyApp && primaryZones.length > 0 && appTotalPct < 99;
        const isFullApp = hasAnyApp && appTotalPct >= 99;

        return {
            lotAreaM2,
            useR02,
            r02Pending,
            primaryZones,
            primaryApps,
            zonesVig,
            presPub,
            zonesR02,
            appR02,
            envExtra,
            isMultiZone,
            hasAnyApp,
            isPartialAppAndZone,
            isFullApp,
            appTotalPct
        };
    }

    function buildLotIncidenceHTML(an) {
        if (!an) return '';

        const fmtPct = (it) => it.sliver ? '&lt; 1%' : `${it.pct.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
        const fmtM2 = (it) => it.sliver ? 'faixa limítrofe' : `${Math.round(it.areaM2).toLocaleString('pt-BR')} m²`;

        let statusCls = 'ok';
        let statusIco = 'fa-circle-check';
        let statusTitle = 'Zoneamento Único (sem incidência de APP)';
        let statusSub = an.primaryZones.length
            ? `Lote integralmente inserido em <b>${esc(an.primaryZones[0].name)}</b>.`
            : 'Nenhuma zona cadastrada sob este polígono.';

        if (an.isFullApp) {
            statusCls = 'danger';
            statusIco = 'fa-triangle-exclamation';
            statusTitle = 'Lote Integralmente em APP / Preservação';
            statusSub = `<b>${an.appTotalPct.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%</b> da área do lote incide sobre faixa de preservação permanente.`;
        } else if (an.isPartialAppAndZone && an.isMultiZone) {
            statusCls = 'danger';
            statusIco = 'fa-triangle-exclamation';
            statusTitle = 'Lote Parcelado em Múltiplas Zonas + APP';
            const zList = an.primaryZones.map(z => `<b>${esc(z.name.split(' - ')[0])}</b> (${fmtPct(z)})`).join(', ');
            statusSub = `Incidência parcial em <b>APP (${an.appTotalPct.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%)</b> combinada com ${zList}.`;
        } else if (an.isPartialAppAndZone) {
            statusCls = 'danger';
            statusIco = 'fa-triangle-exclamation';
            statusTitle = 'Lote Parcialmente em APP + Zoneamento';
            const zMain = an.primaryZones[0];
            statusSub = `<b>${an.appTotalPct.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}% em APP</b> e <b>${fmtPct(zMain)} em ${esc(zMain.name.split(' - ')[0])}</b> — verificar área edificável remanescente.`;
        } else if (an.isMultiZone) {
            statusCls = 'warn';
            statusIco = 'fa-layer-group';
            statusTitle = `Lote Parcelado em ${an.primaryZones.filter(z => !z.sliver && z.pct >= 1).length} Zoneamentos`;
            const zList = an.primaryZones.map(z => `<b>${esc(z.name.split(' - ')[0])}</b> (${fmtPct(z)})`).join(' e ');
            statusSub = `O terreno cruza limite de zoneamento: ${zList}.`;
        }

        // Barra proporcional empilhada (zonas + APP)
        const barItems = [];
        an.primaryZones.forEach(z => { if (!z.sliver && z.pct >= 0.5) barItems.push({ label: z.name.split(' - ')[0], pct: z.pct, color: z.color }); });
        an.primaryApps.forEach(a => { if (!a.sliver && a.pct >= 0.5) barItems.push({ label: 'APP', pct: a.pct, color: '#0a9396', isApp: true }); });
        const barSum = barItems.reduce((s, it) => s + it.pct, 0) || 100;
        const barHtml = barItems.length
            ? `<div class="lot-inc-bar" title="Distribuição proporcional da área do lote">${barItems.map(it => {
                const w = Math.max(3, (it.pct / barSum) * 100);
                return `<span class="lot-inc-seg${it.isApp ? ' app-seg' : ''}" style="width:${w.toFixed(1)}%;background:${esc(it.color)};" title="${esc(it.label)}: ${it.pct.toFixed(1)}%"></span>`;
            }).join('')}</div>`
            : '';

        const renderRows = (list, isApp) => list.map(it => `
            <div class="lot-inc-row${isApp ? ' is-app' : ''}">
                <span class="lot-inc-swatch" style="background:${esc(it.color)};"></span>
                <span class="lot-inc-name">${isApp ? '<i class="fa-solid fa-leaf" style="color:#0a9396;margin-right:4px;"></i>' : ''}${esc(it.name)}</span>
                <span class="lot-inc-val"><b>${fmtPct(it)}</b> <small>(${fmtM2(it)})</small></span>
            </div>`).join('');

        // Se modo servidor com R02, mostra também comparativo compacto do Zoneamento Vigente se diferir
        let compareHtml = '';
        if (an.useR02 && an.zonesVig.length) {
            const vigTxt = an.zonesVig.map(z => `${esc(z.name.split(' - ')[0])} (${fmtPct(z)})`).join(' · ');
            const presTxt = an.presPub.length ? ` + Preservação (${an.presPub.map(p => fmtPct(p)).join(', ')})` : '';
            compareHtml = `<div class="lot-inc-compare"><i class="fa-solid fa-scale-balanced"></i> <b>Vigente (público):</b> ${vigTxt}${presTxt}</div>`;
        }

        const extraHtml = an.envExtra.length
            ? `<div class="lot-inc-extra">${an.envExtra.map(e => `<span><i class="fa-solid fa-shield-halved"></i> <b>${esc(e.name)}</b>: ${fmtPct(e)} (${fmtM2(e)})</span>`).join('')}</div>`
            : '';

        const sourceBadge = an.useR02 ? 'Base: Revisão R02 + APP R02' : 'Base: Zoneamento Vigente + Preservação';
        const pendingHtml = an.r02Pending ? `<div class="lot-inc-compare"><i class="fa-solid fa-spinner fa-spin"></i> Carregando camadas da Revisão R02 para conferência...</div>` : '';

        return `<div class="info-card lot-inc-card lot-inc-${statusCls}" id="lot-incidence-card">
            <div class="lot-inc-head">
                <i class="fa-solid ${statusIco}"></i>
                <div>
                    <div class="lot-inc-title">${statusTitle}</div>
                    <div class="lot-inc-source">${sourceBadge}</div>
                </div>
            </div>
            <p class="lot-inc-sub">${statusSub}</p>
            ${barHtml}
            <div class="lot-inc-list">
                ${renderRows(an.primaryZones, false)}
                ${renderRows(an.primaryApps, true)}
            </div>
            ${extraHtml}
            ${compareHtml}
            ${pendingHtml}
        </div>`;
    }

    function overlaysAt(latlng) {
        const out = [];
        eachFeatureLayer((l, id, restr) => {
            if (!l.getBounds || !l.getBounds().contains(latlng)) return;
            if (pointInGeom(latlng.lat, latlng.lng, l.feature.geometry)) out.push({ title: layerTitle(l, id), name: featureName(l.feature.properties, l.layerDef), restr });
        });
        return out;
    }

    function overlaysHTML(list) {
        if (!list.length) return '<p class="tp-hint">Nenhuma camada poligonal registrada neste ponto.</p>';
        return list.map(o => `<div class="info-row"><span class="info-label">${o.restr ? '<i class="fa-solid fa-lock"></i> ' : ''}${esc(o.title)}:</span><span class="info-value">${esc(o.name)}</span></div>`).join('');
    }

    function buildStaffTechBox(feature, layerDef) {
        if (!GeoAuth.isStaff()) {
            return `<div class="info-card staff-locked-card">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                    <span><i class="fa-solid fa-lock"></i> <b>Dados Técnicos Internos</b> (Exclusivo Servidores)</span>
                    <button type="button" class="tp-btn primary" id="btn-unlock-staff" style="width:auto;padding:5px 10px;">Entrar</button>
                </div>
            </div>`;
        }
        const props = feature.properties || {};
        const per = calcPerimeter(feature.geometry);
        let bboxHtml = '';
        try {
            const temp = L.geoJSON(feature);
            const b = temp.getBounds();
            const nw = toUTM22S(b.getNorth(), b.getWest());
            const se = toUTM22S(b.getSouth(), b.getEast());
            bboxHtml = `
                <div class="info-row"><span class="info-label">Envelope UTM (NO):</span><span class="info-value">E ${nw.x} | N ${nw.y}</span></div>
                <div class="info-row"><span class="info-label">Envelope UTM (SE):</span><span class="info-value">E ${se.x} | N ${se.y}</span></div>`;
        } catch (e) { /* ignore */ }

        return `<div class="info-card staff-tech-card">
            <b class="info-sec" style="color:#15803d;"><i class="fa-solid fa-user-shield"></i> Quadro Técnico Interno (Servidor)</b>
            <div class="info-row"><span class="info-label">Servidor Autenticado:</span><span class="info-value">${esc(GeoAuth.email())}</span></div>
            <div class="info-row"><span class="info-label">ID Interno / FID:</span><span class="info-value">${esc(props.fid ?? props.ID ?? props.id ?? 'N/D')}</span></div>
            <div class="info-row"><span class="info-label">Código da Camada:</span><span class="info-value">${esc(layerDef.id)}</span></div>
            <div class="info-row"><span class="info-label">Perímetro Calculado:</span><span class="info-value">${esc(fmtDist(per))}</span></div>
            ${bboxHtml}
        </div>`;
    }

    function afterDetails(feature, layerDef, latlng, container) {
        state.lastDetail = { feature, layerDef, latlng, restricted: state.restrictedIds.has(layerDef.id) };
        const ov = latlng ? overlaysAt(latlng) : [];
        const lotInc = isLotFeature(layerDef) ? analyzeLotIncidence(feature) : null;
        const wrap = document.createElement('div');
        wrap.innerHTML = `
            ${buildStaffTechBox(feature, layerDef)}
            <div class="info-card">
                <b class="info-sec"><i class="fa-solid fa-layer-group"></i> Camadas Incidentes neste Ponto</b>
                ${latlng ? overlaysHTML(ov) : '<p class="tp-hint">Ponto de clique indisponível.</p>'}
            </div>
            <div class="detail-actions" style="flex-wrap: wrap;">
                <button type="button" class="tp-btn primary" id="btn-ficha"><i class="fa-solid fa-file-pdf"></i> Emitir Ficha (PDF)</button>
                ${latlng ? '<button type="button" class="tp-btn" id="btn-copy-coord"><i class="fa-regular fa-copy"></i> Copiar Coordenadas</button>' : ''}
                <button type="button" class="tp-btn" id="btn-extract-this" style="width: 100%; margin-top: 4px;"><i class="fa-solid fa-vector-square"></i> Extrair Vértices desta Feição</button>
            </div>`;

        // Insere o alerta de parcelamento / múltiplos zoneamentos / APP em destaque logo abaixo do cabeçalho do lote!
        if (lotInc) {
            const incHolder = document.createElement('div');
            incHolder.innerHTML = buildLotIncidenceHTML(lotInc);
            const firstCard = container.querySelector('.info-card');
            if (firstCard && firstCard.nextSibling) container.insertBefore(incHolder.firstElementChild, firstCard.nextSibling);
            else container.prepend(incHolder.firstElementChild);

            // Se o servidor clicou antes da R02 terminar o pré-carregamento, carrega e atualiza o card automaticamente
            if (lotInc.r02Pending && GeoAuth.isStaff()) {
                const seq = state.restrictedLoadSeq;
                const needIds = ['restrito_zon_rev_r02_zoneamento', 'restrito_zon_rev_r02_app']
                    .filter(id => !layersMap[id] && state.restrictedDefsById.has(id));
                Promise.allSettled(needIds.map(id => ensureRestrictedLayerLoaded(state.restrictedDefsById.get(id), seq)))
                    .then(() => {
                        if (state.lastDetail && state.lastDetail.feature === feature) {
                            const updated = analyzeLotIncidence(feature);
                            const existing = $('lot-incidence-card');
                            if (existing && updated) {
                                const tmp = document.createElement('div');
                                tmp.innerHTML = buildLotIncidenceHTML(updated);
                                existing.replaceWith(tmp.firstElementChild);
                            }
                        }
                    });
            }
        }

        container.appendChild(wrap);
        const btnUnlock = $('btn-unlock-staff');
        if (btnUnlock) btnUnlock.addEventListener('click', () => GeoAuth.openLogin('signin'));
        $('btn-ficha').addEventListener('click', () => openFicha(feature, layerDef, latlng, ov, isLotFeature(layerDef) ? analyzeLotIncidence(feature) : null));
        const cc = $('btn-copy-coord');
        if (cc) cc.addEventListener('click', () => copyText(`${latlng.lat.toFixed(6)}, ${latlng.lng.toFixed(6)}`));
        const bExt = $('btn-extract-this');
        if (bExt) bExt.addEventListener('click', () => {
            const rows = featureVertexRows(feature, layerDef.title || layerDef.id);
            if (state.panel !== 'verts') togglePanel('verts');
            showExtraction(rows, 1);
            toast('Vértices da feição extraídos com sucesso!', 'ok', 2500);
        });
    }

    function openFicha(feature, layerDef, latlng, overlays, lotInc) {
        const props = feature.properties || {};
        const staff = GeoAuth.isStaff();
        const geomForArea = isLotFeature(layerDef) ? (asLotPolygonGeom(feature.geometry) || feature.geometry) : feature.geometry;
        const area = calculateApproxArea(geomForArea);
        const per = calcPerimeter(geomForArea);
        const u = latlng ? toUTM22S(latlng.lat, latlng.lng) : null;
        const attrs = Object.entries(props).filter(([k, v]) => (staff || !SKIP_PROPS.has(k)) && v !== null && v !== '')
            .map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(String(v).replace(/\s+/g, ' ').trim())}</td></tr>`).join('');
        const ov = (overlays || []).filter(o => staff || !o.restr)
            .map(o => `<tr><th>${o.restr ? '🔒 ' : ''}${esc(o.title)}</th><td>${esc(o.name)}</td></tr>`).join('');
        let lotIncRows = '';
        if (lotInc && (lotInc.primaryZones.length || lotInc.primaryApps.length)) {
            const fmtP = it => it.sliver ? '< 1% (faixa limítrofe)' : `${it.pct.toFixed(1)}% (≈ ${Math.round(it.areaM2).toLocaleString('pt-BR')} m²)`;
            lotIncRows = [
                ...lotInc.primaryZones.map(z => `<tr><th>Zoneamento (${lotInc.useR02 ? 'Revisão R02' : 'Vigente'})</th><td><b>${esc(z.name)}</b> — ${fmtP(z)}</td></tr>`),
                ...lotInc.primaryApps.map(a => `<tr><th>⚠️ Restrição Ambiental / APP</th><td><b>${esc(a.name)}</b> — ${fmtP(a)}</td></tr>`),
                ...lotInc.envExtra.map(e => `<tr><th>Área Ambiental / UC</th><td><b>${esc(e.name)}</b> — ${fmtP(e)}</td></tr>`)
            ].join('');
        }
        const html = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>Ficha - ${esc(featureName(props, layerDef))}</title>
            <style>
            body{font-family:'Segoe UI',Arial,sans-serif;color:#1e293b;margin:0;padding:24px 32px}
            .head{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:3px solid #0d3b66;padding-bottom:10px;margin-bottom:16px}
            h1{margin:0;font-size:20px;color:#0d3b66}.org{font-size:12px;color:#64748b;text-align:right}
            h2{font-size:14px;color:#0d3b66;margin:18px 0 6px;border-left:4px solid #00a896;padding-left:8px}
            table{width:100%;border-collapse:collapse;font-size:13px}th,td{border:1px solid #e2e8f0;padding:6px 8px;text-align:left;vertical-align:top}
            th{background:#f1f5f9;width:34%;font-weight:600}.int{background:#dcfce7;border:1px solid #16a34a;color:#14532d;padding:8px 12px;font-size:12px;margin-bottom:12px;border-radius:4px}
            .pub{background:#f1f5f9;border:1px solid #cbd5e1;color:#334155;padding:6px 10px;font-size:12px;margin-bottom:12px;border-radius:4px}
            .foot{margin-top:24px;font-size:11px;color:#64748b;border-top:1px solid #e2e8f0;padding-top:8px}
            @media print{body{padding:0}}
            </style></head><body>
            <div class="head"><div><h1>Ficha de Consulta Territorial</h1><div style="font-size:13px">${esc(featureName(props, layerDef))}</div></div>
            <div style="display:flex;align-items:center;gap:12px;"><div class="org"><b>Prefeitura Municipal de Matinhos</b><br>Secretaria Municipal de Urbanismo e Planejamento Urbano<br>${new Date().toLocaleString('pt-BR')}</div><img src="img/logo-urbanismo.png" alt="Secretaria Municipal de Urbanismo e Planejamento Urbano" style="height:48px;width:auto;object-fit:contain;border-radius:6px;border:1px solid #cbd5e1;padding:2px;background:#fff;"></div></div>
            ${staff
                ? `<div class="int"><b>RELATÓRIO TÉCNICO INTERNO (SERVIDOR MUNICIPAL)</b> — Emitido por: ${esc(GeoAuth.email())}</div>`
                : `<div class="pub"><b>CONSULTA PÚBLICA</b> — Caráter meramente informativo ao cidadão.</div>`}
            <h2>Identificação Geométrica</h2><table><tr><th>Camada consultada</th><td>${esc(layerDef.title)}</td></tr>
            <tr><th>Área aproximada</th><td>${esc(fmtArea(area))}</td></tr>
            <tr><th>Perímetro aproximado</th><td>${esc(fmtDist(per))}</td></tr>
            ${u ? `<tr><th>Ponto consultado (Lat/Lon)</th><td>${latlng.lat.toFixed(6)}, ${latlng.lng.toFixed(6)}</td></tr><tr><th>UTM 22S SIRGAS 2000</th><td>E ${u.x} &nbsp; N ${u.y}</td></tr>` : ''}</table>
            ${lotIncRows ? `<h2>Análise de Incidência no Lote (Zoneamento &amp; APP)</h2><table>${lotIncRows}</table>` : ''}
            ${ov ? `<h2>Camadas incidentes no ponto</h2><table>${ov}</table>` : ''}
            ${attrs ? `<h2>Atributos Cadastrais</h2><table>${attrs}</table>` : ''}
            <div class="foot">Documento gerado pelo Geoportal Oficial de Matinhos (SIRGAS 2000). Consulte a Secretaria Municipal de Urbanismo e Planejamento Urbano para certidões oficiais.</div>
            <script>window.onload=function(){setTimeout(function(){window.print()},300)}<\/script></body></html>`;
        const w = window.open('', '_blank');
        if (!w) { toast('O navegador bloqueou a nova janela. Permita pop-ups para gerar a ficha.', 'err', 6000); return; }
        w.document.open(); w.document.write(html); w.document.close();
    }

    /* ---------- auto-teste (?selftest=1) ---------- */
    function selfTest() {
        const results = [];
        const t = (name, fn) => { try { const r = fn(); results.push({ name, ok: r === true, info: r === true ? '' : String(r) }); } catch (e) { results.push({ name, ok: false, info: e.message }); } };
        t('utm ida e volta', () => { const u = toUTM22S(-25.8175, -48.536); const b = fromUTM22S(parseFloat(u.x), parseFloat(u.y)); const e = Math.hypot((b.lat + 25.8175) * 110574, (b.lng + 48.536) * 100000); return e < 0.05 || 'erro ' + e; });
        t('utm conhecido', () => { const b = fromUTM22S(752453.75, 7153896.31); return (Math.abs(b.lat + 25.711167) < 1e-4 && Math.abs(b.lng + 48.484051) < 1e-4) || JSON.stringify(b); });
        t('ponto em polígono com furo', () => { const g = { type: 'Polygon', coordinates: [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]], [[4, 4], [6, 4], [6, 6], [4, 6], [4, 4]]] }; return (pointInGeom(1, 1, g) && !pointInGeom(5, 5, g) && !pointInGeom(20, 20, g)) || 'falhou'; });
        t('normalização de acentos', () => norm('Balneário Çá') === 'balneario ca' || norm('Balneário Çá'));
        t('KML', () => { const k = toKML({ features: [{ properties: { nome: 'A&B' }, geometry: { type: 'Point', coordinates: [-48, -25] } }] }, 'x'); return (k.includes('<Placemark>') && k.includes('A&amp;B') && k.includes('-48,-25,0')) || k; });
        t('busca nos dados carregados', () => { const n = Object.keys(layersMap).length; if (!n) return 'sem camadas'; return searchFeatures('gaivotas', 'all', false).length > 0 || 'nenhum resultado para gaivotas'; });
        const pre = document.createElement('pre');
        pre.id = 'selftest';
        pre.textContent = JSON.stringify(results);
        pre.style.display = 'none';
        document.body.appendChild(pre);
        document.title = 'SELFTEST ' + (results.every(r => r.ok) ? 'OK' : 'FALHOU');
    }

    function setupMapScrollAndMiddlePan() {
        if (!map) return;
        const container = map.getContainer();
        if (!container) return;

        if (map.scrollWheelZoom) map.scrollWheelZoom.enable();
        if (map.dragging) map.dragging.enable();

        // Garante que o scroll (wheel) sobre marcadores, vértices ou feições no mapa sempre faça zoom quando fora dos painéis
        container.addEventListener('wheel', e => {
            if (e.target && e.target.closest && e.target.closest('#tools-dock, #tool-panels, .leaflet-popup-content, .measure-card')) return;
            if (map.scrollWheelZoom && !map.scrollWheelZoom.enabled()) {
                map.scrollWheelZoom.enable();
            }
        }, { capture: true, passive: true });

        // Atualiza a pré-visualização do desenho após zoom com o scroll do mouse
        map.on('zoomend', () => {
            if (state.drawMode && state.drawPts.length && state.lastCursorContainerPt) {
                const ll = map.containerPointToLatLng(state.lastCursorContainerPt);
                const t = state.snapOn ? findSnap(ll) : null;
                state.activeSnap = t;
                showSnapMarker(t);
                updateLivePreview(t ? t.ll : ll);
            }
        });

        // Permite arrastar o mapa (pan) pressionando o botão do scroll do mouse (botão do meio, button === 1), padrão CAD/GIS
        let midDrag = false;
        let lastX = 0;
        let lastY = 0;
        container.addEventListener('mousedown', e => {
            if (e.button !== 1) return;
            if (e.target && e.target.closest && e.target.closest('#tools-dock, #tool-panels')) return;
            e.preventDefault();
            e.stopPropagation();
            midDrag = true;
            lastX = e.clientX;
            lastY = e.clientY;
            container.style.cursor = 'grabbing';
        }, true);

        window.addEventListener('mousemove', e => {
            if (!midDrag) return;
            const dx = lastX - e.clientX;
            const dy = lastY - e.clientY;
            lastX = e.clientX;
            lastY = e.clientY;
            if (dx !== 0 || dy !== 0) {
                map.panBy([dx, dy], { animate: false });
            }
        }, true);

        window.addEventListener('mouseup', e => {
            if (!midDrag || e.button !== 1) return;
            midDrag = false;
            container.style.cursor = '';
        }, true);

        container.addEventListener('auxclick', e => {
            if (e.button === 1) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, true);
    }

    /* ---------- init ---------- */
    function init() {
        buildDock();
        setupMapScrollAndMiddlePan();
        try { if (localStorage.getItem('geoportal-dark') === '1') setDark(true); } catch (e) { /* ignore */ }
        document.addEventListener('fullscreenchange', () => {
            const b = $('dock-fullscreen');
            if (b) {
                const fs = !!document.fullscreenElement;
                b.classList.toggle('active', fs);
                b.innerHTML = `<i class="fa-solid ${fs ? 'fa-compress' : 'fa-expand'}"></i><span>${fs ? 'Sair Tela Cheia' : 'Tela Cheia'}</span>`;
            }
            setTimeout(() => map.invalidateSize(), 200);
        });
        const tabCamadasEl = $('tab-camadas');
        if (tabCamadasEl) {
            tabCamadasEl.addEventListener('change', () => {
                if (state.printPreview) refreshPrintFrameContent();
            });
        }
        document.addEventListener('keydown', e => {
            const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target.tagName || ''));
            if (e.key === 'Escape') {
                if (state.drawMode) stopActiveDraw();
                else if (state.panel) closePanel();
            }
            if (e.key === 'Enter' && !typing && (state.drawMode === 'line' || state.drawMode === 'polygon')) {
                finishActiveDraw();
            }
            if (e.key === '/' && !typing) { e.preventDefault(); const s = $('search-input'); if (s) s.focus(); }
        });
        GeoAuth.onChange(onAuthChange);
        GeoAuth.onChange(syncAdminUI);
        const btnStaffLogin = $('btn-staff-section-login');
        if (btnStaffLogin) {
            btnStaffLogin.addEventListener('click', () => GeoAuth.openLogin('signin'));
        }
        syncStaffSectionVisibility();
        setupUsageTracking();
        syncAdminUI();
        if (/[?&]selftest=1/.test(location.search)) setTimeout(selfTest, 4000);
        const qs = new URLSearchParams(location.search);
        if (qs.get('dark') === '1') setDark(true);
        if (qs.get('login') === '1') setTimeout(() => GeoAuth.openLogin(), 800);
        if (qs.get('panel') && PANELS[qs.get('panel')]) setTimeout(() => togglePanel(qs.get('panel')), 800);
    }

    return { init, afterDetails, toast, fromUTM22S, pointInGeom, searchFeatures, openPanel: name => { if (state.panel !== name) togglePanel(name); } };
})();
window.GeoTools = GeoTools;
