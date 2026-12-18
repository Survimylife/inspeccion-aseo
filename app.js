// =========================================================================
// CONFIGURACIÓN DE GOOGLE APPS SCRIPT (RECEPTOR EN GOOGLE DRIVE)
// =========================================================================

const ELEMENTOS_BASE = [
  'Pisos',
  'Columnas',
  'Paredes',
  'Vidrios',
  'Techos',
  'Cubiertas',
  'Fachadas',
  'Componentes EEM'
];

const CATEGORIAS_OBSERVACION = [...ELEMENTOS_BASE, 'Otros'];
const TIPOS_MOSAICO = {
  vertical_3: {
    etiqueta: 'Vertical (6cm × 4cm - máx. 3)',
    maxFotos: 3,
    aspectRatio: 4 / 6,
    width: 800,
    height: 1200
  },
  horizontal_2: {
    etiqueta: 'Horizontal (4cm × 6cm - máx. 2)',
    maxFotos: 2,
    aspectRatio: 6 / 4,
    width: 1200,
    height: 800
  }
};

// Estado de la aplicación
let estadoElementos = ELEMENTOS_BASE.map((nombre) => ({
  nombre,
  calificacion: 0,
  fallas: 0
}));
let cropper = null;
let hallazgoRecorteActual = null;
let fotoIdEditandoActual = null;
let fotoOriginalRecorteActual = null;
let fotosRecortadasCache = new Map();
let timerAutoguardado = null;
let visorEstado = { hIdx: null, fIdx: 0 };

// =========================================================================
// INICIALIZACIÓN Y RECUPERACIÓN DE BORRADOR
// =========================================================================
document.addEventListener('DOMContentLoaded', async () => {
  procesarConfiguracionInicial();
  registrarServiceWorker();
  inicializarFecha();

  const borradorRecuperado = await cargarBorradorLocal();
  await cargarTodasFotosBorradorEnCache();

  if (borradorRecuperado) {
    document.getElementById('inspector').value = borradorRecuperado.inspector || '';
    document.getElementById('estacion').value = borradorRecuperado.estacion || 'T1';
    if (Array.isArray(borradorRecuperado.elementos) && borradorRecuperado.elementos.length === ELEMENTOS_BASE.length) {
      estadoElementos = borradorRecuperado.elementos;
    }
    if (Array.isArray(borradorRecuperado.hallazgos) && borradorRecuperado.hallazgos.length > 0) {
      hallazgos = [];
      for (const h of borradorRecuperado.hallazgos) {
        const fotosIds = [];
        for (const f of (h.fotos || [])) {
          if (typeof f === 'string' && f.startsWith('data:image')) {
            const nuevoId = `foto_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            await guardarFotoBorrador(nuevoId, f, f);
            fotosIds.push(nuevoId);
          } else {
            fotosIds.push(f);
          }
        }
        hallazgos.push({
          ...h,
          fotos: fotosIds,
          fallas: Math.max(0, Number(h.fallas) || 0),
          colapsado: Boolean(h.colapsado)
        });
      }
    } else {
      inicializarHallazgosPorDefecto();
    }
  } else {
    inicializarHallazgosPorDefecto();
  }

  recalcularFallasPorElemento();
  renderizarElementos();
  renderizarHallazgos();
  actualizarResumen();
  configurarEventos();
  seleccionarEstacionUI(document.getElementById('estacion').value, false);
  await actualizarEstadoEstaciones();
  verificarEstadoRed();
  await actualizarContadorPendientes();
});

function procesarConfiguracionInicial() {
  const params = new URLSearchParams(window.location.search);
  const urlParam = params.get('url');
  const tokenParam = params.get('token');

  if (urlParam) {
    localStorage.setItem('script_url_aseo', urlParam.trim());
  }
  if (tokenParam) {
    localStorage.setItem('token_equipo_aseo', tokenParam.trim());
  }

  if (urlParam || tokenParam) {
    const urlLimpia = window.location.origin + window.location.pathname;
    window.history.replaceState({}, document.title, urlLimpia);
  }
}

function registrarServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(console.error);
  }
}

function obtenerFechaHoyDMY() {
  const hoy = new Date();
  const dd = String(hoy.getDate()).padStart(2, '0');
  const mm = String(hoy.getMonth() + 1).padStart(2, '0');
  const aaaa = hoy.getFullYear();
  return `${dd}/${mm}/${aaaa}`;
}

function obtenerSemanaISO(fecha = new Date()) {
  const f = new Date(Date.UTC(fecha.getFullYear(), fecha.getMonth(), fecha.getDate()));
  const diaSemana = f.getUTCDay() || 7;
  f.setUTCDate(f.getUTCDate() + 4 - diaSemana);
  const inicioAnio = new Date(Date.UTC(f.getUTCFullYear(), 0, 1));
  const numSemana = Math.ceil((((f - inicioAnio) / 86400000) + 1) / 7);
  return {
    semana: numSemana,
    anioISO: f.getUTCFullYear()
  };
}

function inicializarFecha() {
  document.getElementById('fecha').value = obtenerFechaHoyDMY();
  const { semana } = obtenerSemanaISO();
  const inputSemana = document.getElementById('semana');
  if (inputSemana) {
    inputSemana.value = String(semana).padStart(2, '0');
  }
}

const ESTACIONES_LISTA = ['T1', 'T2', 'T3', 'T4'];

function obtenerClaveSemanaActual() {
  const { semana, anioISO } = obtenerSemanaISO(new Date());
  return {
    anioISO,
    semanaTexto: `S${String(semana).padStart(2, '0')}`,
    clave: `${anioISO}_S${String(semana).padStart(2, '0')}`
  };
}

function obtenerHechasLocales(claveSemana) {
  try {
    const mapa = JSON.parse(localStorage.getItem('estaciones_hechas_aseo') || '{}');
    return Array.isArray(mapa[claveSemana]) ? mapa[claveSemana] : [];
  } catch {
    return [];
  }
}

function marcarEstacionHechaLocal(estacion, claveSemana = obtenerClaveSemanaActual().clave) {
  try {
    const mapa = JSON.parse(localStorage.getItem('estaciones_hechas_aseo') || '{}');
    const actuales = new Set(Array.isArray(mapa[claveSemana]) ? mapa[claveSemana] : []);
    actuales.add(estacion);
    mapa[claveSemana] = Array.from(actuales);
    localStorage.setItem('estaciones_hechas_aseo', JSON.stringify(mapa));
  } catch (e) {
    console.error('Error guardando estado local de estación:', e);
  }
}

function pintarBotonesEstaciones(listaHechas) {
  const setHechas = new Set(listaHechas);
  const inputEstacion = document.getElementById('estacion');
  let estacionActual = inputEstacion.value;

  document.querySelectorAll('.estacion-btn').forEach((btn) => {
    const est = btn.dataset.est;
    const estaHecha = setHechas.has(est);

    btn.classList.remove('pendiente', 'completada', 'active');
    btn.disabled = estaHecha;
    btn.classList.add(estaHecha ? 'completada' : 'pendiente');
  });

  // Si la estación seleccionada ya está hecha, saltar a la primera pendiente
  if (setHechas.has(estacionActual)) {
    const siguientePendiente = ESTACIONES_LISTA.find((est) => !setHechas.has(est));
    if (siguientePendiente) {
      inputEstacion.value = siguientePendiente;
      estacionActual = siguientePendiente;
    }
  }

  // Marcar como activa solo si no está bloqueada
  if (!setHechas.has(estacionActual)) {
    const btnActivo = document.querySelector(`.estacion-btn[data-est="${estacionActual}"]`);
    if (btnActivo) btnActivo.classList.add('active');
  }

  // Deshabilitar Finalizar cuando las 4 estaciones estén completadas
  const todasListas = ESTACIONES_LISTA.every((est) => setHechas.has(est));
  const btnFinalizar = document.getElementById('btn-guardar-enviar');
  if (btnFinalizar) {
    btnFinalizar.disabled = todasListas;
  }
}

function seleccionarEstacionUI(estacion, guardar = true) {
  const estValida = ESTACIONES_LISTA.includes(estacion) ? estacion : 'T1';
  document.getElementById('estacion').value = estValida;
  document.querySelectorAll('.estacion-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.est === estValida);
  });
  if (guardar) programarAutoguardado();
}

function reemplazarHechasLocales(listaEstaciones, claveSemana = obtenerClaveSemanaActual().clave) {
  try {
    const mapa = JSON.parse(localStorage.getItem('estaciones_hechas_aseo') || '{}');
    mapa[claveSemana] = Array.from(new Set(listaEstaciones));
    localStorage.setItem('estaciones_hechas_aseo', JSON.stringify(mapa));
  } catch (e) {
    console.error('Error actualizando estado local de estaciones:', e);
  }
}

async function actualizarEstadoEstaciones() {
  const { anioISO, semanaTexto, clave } = obtenerClaveSemanaActual();
  const pendientesCola = await obtenerPendientes();
  const hechasCola = pendientesCola
    .filter((p) => p.nombreCarpeta && p.nombreCarpeta.startsWith(`${clave}_`))
    .map((p) => p.jsonDatos?.estacion)
    .filter(Boolean);

  const scriptUrl = localStorage.getItem('script_url_aseo');
  const tokenEquipo = localStorage.getItem('token_equipo_aseo');

  // Si hay conexión y credenciales, Google Drive es la fuente de verdad
  if (navigator.onLine && scriptUrl && tokenEquipo) {
    try {
      const urlConsulta = `${scriptUrl.trim()}?anio=${encodeURIComponent(anioISO)}&semana=${encodeURIComponent(semanaTexto)}&token=${encodeURIComponent(tokenEquipo.trim())}&t=${Date.now()}`;
      const resp = await fetch(urlConsulta, { cache: 'no-store' });
      if (resp.ok) {
        const data = await resp.json();
        if (data.status === 'ok' && Array.isArray(data.hechas)) {
          reemplazarHechasLocales(data.hechas, clave);
          pintarBotonesEstaciones(Array.from(new Set([...data.hechas, ...hechasCola])));
          return;
        }
      }
    } catch (err) {
      console.warn('No se pudo consultar el estado de estaciones en Drive:', err);
    }
  }

  // Respaldo solo si no hay internet o falló la consulta a Drive
  const combinadas = new Set([...obtenerHechasLocales(clave), ...hechasCola]);
  pintarBotonesEstaciones(Array.from(combinadas));
}

function verificarEstadoRed() {
  const badge = document.getElementById('estado-red');
  const actualizar = () => {
    if (navigator.onLine) {
      badge.textContent = 'En línea';
      badge.className = 'badge online';
    } else {
      badge.textContent = 'Sin conexión';
      badge.className = 'badge offline';
    }
  };
  window.addEventListener('online', actualizar);
  window.addEventListener('offline', actualizar);
  actualizar();
}

// =========================================================================
// BASE DE DATOS LOCAL (INDEXEDDB)
// =========================================================================
function abrirDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('InspeccionesAseoDB', 3);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('pendientes')) {
        db.createObjectStore('pendientes', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('borrador_actual')) {
        db.createObjectStore('borrador_actual', { keyPath: 'clave' });
      }
      if (!db.objectStoreNames.contains('fotos_borrador')) {
        db.createObjectStore('fotos_borrador', { keyPath: 'id' });
      }
    };
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror = (e) => reject(e.target.error);
  });
}

async function guardarFotoBorrador(id, originalDataUrl, recortadaDataUrl) {
  const db = await abrirDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('fotos_borrador', 'readwrite');
    tx.objectStore('fotos_borrador').put({
      id,
      original: originalDataUrl,
      recortada: recortadaDataUrl
    });
    tx.oncomplete = () => {
      fotosRecortadasCache.set(id, recortadaDataUrl);
      resolve();
    };
    tx.onerror = (e) => reject(e.target.error);
  });
}

async function obtenerFotoBorrador(id) {
  const db = await abrirDB();
  return new Promise((resolve) => {
    const tx = db.transaction('fotos_borrador', 'readonly');
    const req = tx.objectStore('fotos_borrador').get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => resolve(null);
  });
}

async function eliminarFotoBorrador(id) {
  const db = await abrirDB();
  return new Promise((resolve) => {
    const tx = db.transaction('fotos_borrador', 'readwrite');
    tx.objectStore('fotos_borrador').delete(id);
    tx.oncomplete = () => {
      fotosRecortadasCache.delete(id);
      resolve();
    };
  });
}

async function cargarTodasFotosBorradorEnCache() {
  const db = await abrirDB();
  return new Promise((resolve) => {
    const tx = db.transaction('fotos_borrador', 'readonly');
    const req = tx.objectStore('fotos_borrador').getAll();
    req.onsuccess = () => {
      fotosRecortadasCache.clear();
      (req.result || []).forEach((item) => {
        fotosRecortadasCache.set(item.id, item.recortada);
      });
      resolve();
    };
    req.onerror = () => resolve();
  });
}

async function limpiarBorradorLocal() {
  const db = await abrirDB();
  return new Promise((resolve) => {
    const tx = db.transaction(['borrador_actual', 'fotos_borrador'], 'readwrite');
    tx.objectStore('borrador_actual').delete('activo');
    tx.objectStore('fotos_borrador').clear();
    tx.oncomplete = () => {
      fotosRecortadasCache.clear();
      resolve();
    };
  });
}

function programarAutoguardado() {
  const badge = document.getElementById('estado-guardado');
  if (badge) badge.textContent = 'Guardando borrador...';

  clearTimeout(timerAutoguardado);
  timerAutoguardado = setTimeout(async () => {
    await guardarBorradorLocal();
    if (badge) {
      const hora = new Date().toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23'
      });
      badge.textContent = `Borrador guardado (${hora})`;
    }
  }, 250);
}

async function guardarBorradorLocal() {
  try {
    const db = await abrirDB();
    const datosBorrador = {
      clave: 'activo',
      inspector: document.getElementById('inspector').value,
      estacion: document.getElementById('estacion').value,
      fecha: document.getElementById('fecha').value,
      elementos: estadoElementos,
      hallazgos: hallazgos,
      actualizado: Date.now()
    };
    return new Promise((resolve, reject) => {
      const tx = db.transaction('borrador_actual', 'readwrite');
      tx.objectStore('borrador_actual').put(datosBorrador);
      tx.oncomplete = () => resolve();
      tx.onerror = (e) => reject(e.target.error);
    });
  } catch (err) {
    console.error('Error guardando borrador:', err);
  }
}

async function cargarBorradorLocal() {
  try {
    const db = await abrirDB();
    return new Promise((resolve) => {
      const tx = db.transaction('borrador_actual', 'readonly');
      const req = tx.objectStore('borrador_actual').get('activo');
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function guardarEnColaLocal(paquete) {
  const db = await abrirDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('pendientes', 'readwrite');
    tx.objectStore('pendientes').put(paquete);
    tx.oncomplete = () => resolve();
    tx.onerror = (e) => reject(e.target.error);
  });
}

async function obtenerPendientes() {
  const db = await abrirDB();
  return new Promise((resolve) => {
    const tx = db.transaction('pendientes', 'readonly');
    const req = tx.objectStore('pendientes').getAll();
    req.onsuccess = () => resolve(req.result || []);
  });
}

async function eliminarPendiente(id) {
  const db = await abrirDB();
  return new Promise((resolve) => {
    const tx = db.transaction('pendientes', 'readwrite');
    tx.objectStore('pendientes').delete(id);
    tx.oncomplete = () => resolve();
  });
}

async function actualizarContadorPendientes() {
  const lista = await obtenerPendientes();
  const panel = document.getElementById('panel-pendientes');
  document.getElementById('contador-pendientes').textContent = lista.length;
  if (lista.length > 0) panel.classList.remove('hidden');
  else panel.classList.add('hidden');
}

// =========================================================================
// EVALUACIÓN DE ELEMENTOS Y CÁLCULO DE INDICADORES
// =========================================================================
function recalcularFallasPorElemento() {
  const conteos = {};
  ELEMENTOS_BASE.forEach((nombre) => {
    conteos[nombre] = 0;
  });

  hallazgos.forEach((h) => {
    const cat = h.elemento;
    const cant = Math.max(0, Number(h.fallas) || 0);
    if (Object.prototype.hasOwnProperty.call(conteos, cat)) {
      conteos[cat] += cant;
    }
  });

  estadoElementos.forEach((el) => {
    el.fallas = conteos[el.nombre] || 0;
  });
}

function renderizarElementos() {
  recalcularFallasPorElemento();
  const contenedor = document.getElementById('lista-elementos');
  contenedor.innerHTML = '';

  estadoElementos.forEach((el, idx) => {
    const div = document.createElement('div');
    div.className = 'elemento-item';
    div.innerHTML = `
      <div class="elemento-titulo">${el.nombre}</div>
      <div class="controles-fila">
        <div class="calif-btns">
          ${[0, 1, 2, 3]
            .map(
              (val) =>
                `<button type="button" class="calif-btn ${el.calificacion === val ? 'active' : ''}" data-idx="${idx}" data-val="${val}">${val}</button>`
            )
            .join('')}
        </div>
        <div class="fallas-badge-total ${el.fallas > 0 ? 'tiene-fallas' : ''}">
          Fallas: ${el.fallas}
        </div>
      </div>
    `;
    contenedor.appendChild(div);
  });

  contenedor.querySelectorAll('.calif-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      const idx = Number(e.target.dataset.idx);
      const val = Number(e.target.dataset.val);
      estadoElementos[idx].calificacion = val;

      renderizarElementos();
      actualizarResumen();
      programarAutoguardado();
    });
  });
}

function formatearListaCriticos(criticosRaw) {
  if (!criticosRaw) return 'Ninguno';

  const items = Array.isArray(criticosRaw)
    ? criticosRaw.map((x) => String(x).trim()).filter(Boolean)
    : String(criticosRaw).split(',').map((x) => x.trim()).filter(Boolean);

  if (items.length === 0 || (items.length === 1 && items[0].toLowerCase() === 'ninguno')) {
    return 'Ninguno';
  }

  const formateados = items.map((texto, idx) => {
    const normalizado = texto
      .split(/\s+/)
      .map((p) => (p.length > 1 && p === p.toUpperCase() ? p : p.toLowerCase()))
      .join(' ');

    return idx === 0
      ? normalizado.charAt(0).toUpperCase() + normalizado.slice(1)
      : normalizado;
  });

  if (formateados.length === 1) return formateados[0];
  if (formateados.length === 2) return `${formateados[0]} y ${formateados[1]}`;
  return `${formateados.slice(0, -1).join(', ')} y ${formateados[formateados.length - 1]}`;
}

function calcularResultados() {
  recalcularFallasPorElemento();
  const sumaCalif = estadoElementos.reduce((acc, el) => acc + el.calificacion, 0);
  const maxPuntos = estadoElementos.length * 3;
  const porcentaje = Math.round((1 - sumaCalif / maxPuntos) * 100);

  let categoria = 'Excelente';
  if (porcentaje <= 20) categoria = 'Deficiente';
  else if (porcentaje <= 40) categoria = 'Regular';
  else if (porcentaje <= 60) categoria = 'Aceptable';
  else if (porcentaje <= 80) categoria = 'Bueno';

  const totalFallas = estadoElementos.reduce((acc, el) => acc + el.fallas, 0);
  const maxCalif = Math.max(...estadoElementos.map((e) => e.calificacion));
  const maxFallas = Math.max(...estadoElementos.map((e) => e.fallas));

  let criticos = 'Ninguno';

  if (maxCalif > 0 || maxFallas > 0) {
    const elementosCriticos = estadoElementos
      .map((e) => {
        const normCalif = maxCalif > 0 ? e.calificacion / maxCalif : 1;
        const normFallas = maxFallas > 0 ? e.fallas / maxFallas : 1;
        const indiceCriticidad = normCalif * normFallas * 100;
        return { nombre: e.nombre, indiceCriticidad };
      })
      .filter((e) => e.indiceCriticidad >= 80)
      .sort((a, b) => b.indiceCriticidad - a.indiceCriticidad);

    if (elementosCriticos.length > 0) {
      criticos = formatearListaCriticos(elementosCriticos.map((e) => e.nombre));
    }
  }

  return { porcentaje, categoria, totalFallas, criticos };
}

const ETIQUETAS_CORTAS_FLOTANTE = {
  'Componentes EEM': 'Comp. EEM'
};

function actualizarResumen() {
  const { porcentaje, categoria, totalFallas, criticos } = calcularResultados();
  document.getElementById('res-calificacion').textContent = `${porcentaje}% - ${categoria}`;
  document.getElementById('res-fallas').textContent = totalFallas;
  document.getElementById('res-critico').textContent = criticos;

  const floatFallas = document.getElementById('float-fallas');
  if (floatFallas) floatFallas.textContent = totalFallas;

  const floatGrid = document.getElementById('float-desglose-grid');
  if (floatGrid) {
    floatGrid.innerHTML = estadoElementos
      .map((el) => {
        const nombreCorto = ETIQUETAS_CORTAS_FLOTANTE[el.nombre] || el.nombre;
        const tieneFallas = el.fallas > 0;
        return `
          <div class="float-cat-item ${tieneFallas ? 'activa' : ''}">
            <span>${nombreCorto}:</span>
            <strong>${el.fallas}</strong>
          </div>
        `;
      })
      .join('');
  }
}

function inicializarHallazgosPorDefecto() {
  hallazgos = CATEGORIAS_OBSERVACION.map((categoria, idx) => ({
    id: Date.now() + idx + Math.random(),
    elemento: categoria,
    tipoMosaico: 'vertical_3',
    fallas: 0,
    descripcion: '',
    fotos: [],
    colapsado: true
  }));
}

// =========================================================================
// HALLAZGOS, CONTADOR POR OBSERVACIÓN, RECORTE Y VISOR DE FOTOS
// =========================================================================
function agregarHallazgo(guardar = true, enfocarNueva = true) {
  const nuevoHallazgo = {
    id: Date.now() + Math.random(),
    elemento: ELEMENTOS_BASE[0],
    tipoMosaico: 'vertical_3',
    fallas: 0,
    descripcion: '',
    fotos: [],
    colapsado: false
  };
  hallazgos.push(nuevoHallazgo);
  renderizarHallazgos();
  renderizarElementos();
  actualizarResumen();
  if (guardar) programarAutoguardado();

  if (enfocarNueva) {
    const tarjetas = document.querySelectorAll('#lista-hallazgos .hallazgo-card');
    const ultima = tarjetas[tarjetas.length - 1];
    if (ultima) {
      ultima.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }
}

function renderizarHallazgos() {
  const contenedor = document.getElementById('lista-hallazgos');
  contenedor.innerHTML = '';

  hallazgos.forEach((h, idx) => {
    const tipoActual = TIPOS_MOSAICO[h.tipoMosaico] ? h.tipoMosaico : 'vertical_3';
    h.tipoMosaico = tipoActual;
    const esOtros = h.elemento === 'Otros';
    h.fallas = esOtros ? 0 : Math.max(0, Number(h.fallas) || 0);

    const configMosaico = TIPOS_MOSAICO[tipoActual];
    const limiteAlcanzado = h.fotos.length >= configMosaico.maxFotos;
    const claseThumb = tipoActual === 'horizontal_2' ? 'foto-thumb horizontal' : 'foto-thumb vertical';
    const estaColapsado = Boolean(h.colapsado);

    const textoResumen = esOtros
      ? `${h.elemento} · ${h.fotos.length} fotos`
      : `${h.elemento} · ${h.fallas} fallas · ${h.fotos.length} fotos`;

    const card = document.createElement('div');
    card.className = 'hallazgo-card';
    card.innerHTML = `
      <div class="hallazgo-titulo-bar" data-idx="${idx}" title="Toca para plegar o desplegar">
        <span class="hallazgo-titulo">${estaColapsado ? '▶' : '▼'} Observación #${idx + 1}</span>
        <span class="hallazgo-resumen-pill">${textoResumen}</span>
      </div>

      <div class="hallazgo-cuerpo ${estaColapsado ? 'colapsado' : ''}">
        <div class="hallazgo-controles">
          <div class="hallazgo-fila">
            <select class="sel-elemento-hallazgo" data-idx="${idx}">
              ${CATEGORIAS_OBSERVACION.map(
                (el) => `<option value="${el}" ${h.elemento === el ? 'selected' : ''}>${el}</option>`
              ).join('')}
            </select>
            <button type="button" class="btn btn-danger btn-del-hallazgo" data-idx="${idx}">Eliminar</button>
          </div>
          <div class="hallazgo-fila">
            <select class="sel-mosaico-hallazgo" data-idx="${idx}">
              ${Object.entries(TIPOS_MOSAICO)
                .map(
                  ([clave, cfg]) =>
                    `<option value="${clave}" ${tipoActual === clave ? 'selected' : ''}>${cfg.etiqueta}</option>`
                )
                .join('')}
            </select>
          </div>
          ${
            esOtros
              ? ''
              : `<div class="hallazgo-fallas-row">
                  <span>Cantidad de fallas:</span>
                  <div class="fallas-counter">
                    <button type="button" class="btn-hallazgo-menos" data-idx="${idx}">-</button>
                    <input type="number" min="0" value="${h.fallas}" data-idx="${idx}" class="inp-hallazgo-fallas" />
                    <button type="button" class="btn-hallazgo-mas" data-idx="${idx}">+</button>
                  </div>
                </div>`
          }
        </div>

        <textarea class="txt-desc" data-idx="${idx}" placeholder="Ingresa la descripción de las observaciones">${h.descripcion}</textarea>

        ${
          limiteAlcanzado
            ? `<div class="hint" style="margin-top: 10px; text-align: center;">Máximo de ${configMosaico.maxFotos} fotos alcanzado para este mosaico.</div>`
            : `<div style="margin-top: 10px; display: flex; justify-content: center; gap: 10px; flex-wrap: wrap;">
                <label class="btn btn-sec">
                  📷 Tomar foto
                  <input type="file" accept="image/*" capture="environment" class="inp-foto" data-idx="${idx}" hidden />
                </label>
                <label class="btn btn-sec">
                  🖼️ Adjuntar foto
                  <input type="file" accept="image/*" class="inp-foto" data-idx="${idx}" hidden />
                </label>
              </div>`
        }

        <div class="hint" style="margin-top: 6px; text-align: center;">
          Fotos adjuntas: ${h.fotos.length} / ${configMosaico.maxFotos} (mínimo 1)
        </div>

        <div class="fotos-preview">
          ${h.fotos
            .map((fotoId, fIdx) => {
              const src = fotosRecortadasCache.get(fotoId) || '';
              return `
              <div class="${claseThumb}" data-hidx="${idx}" data-fidx="${fIdx}">
                <img src="${src}" alt="Foto ${fIdx + 1}" />
                <button type="button" class="btn-del-foto" data-hidx="${idx}" data-fidx="${fIdx}">×</button>
              </div>`;
            })
            .join('')}
        </div>
      </div>
    `;
    contenedor.appendChild(card);
  });

  // Plegar / desplegar tarjeta
  contenedor.querySelectorAll('.hallazgo-titulo-bar').forEach((bar) => {
    bar.addEventListener('click', (e) => {
      const idx = Number(e.currentTarget.dataset.idx);
      hallazgos[idx].colapsado = !hallazgos[idx].colapsado;
      renderizarHallazgos();
      programarAutoguardado();
    });
  });

  // Cambio de categoría
  contenedor.querySelectorAll('.sel-elemento-hallazgo').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const idx = Number(e.target.dataset.idx);
      hallazgos[idx].elemento = e.target.value;
      if (e.target.value === 'Otros') {
        hallazgos[idx].fallas = 0;
      }
      renderizarHallazgos();
      renderizarElementos();
      actualizarResumen();
      programarAutoguardado();
    });
  });

  // Cambio de mosaico
  contenedor.querySelectorAll('.sel-mosaico-hallazgo').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const idx = Number(e.target.dataset.idx);
      const nuevoTipo = e.target.value;
      const tipoAnterior = hallazgos[idx].tipoMosaico;

      if (hallazgos[idx].fotos.length > 0) {
        const confirmado = confirm(
          'Al cambiar el tipo de mosaico se borrarán las fotos actuales de esta observación. ¿Deseas continuar?'
        );
        if (!confirmado) {
          e.target.value = tipoAnterior;
          return;
        }
        hallazgos[idx].fotos = [];
      }

      hallazgos[idx].tipoMosaico = nuevoTipo;
      renderizarHallazgos();
      programarAutoguardado();
    });
  });

  // Contadores individuales de fallas por observación
  contenedor.querySelectorAll('.btn-hallazgo-menos').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      const idx = Number(e.target.dataset.idx);
      if (hallazgos[idx].fallas > 0) {
        hallazgos[idx].fallas--;
      }
      renderizarHallazgos();
      renderizarElementos();
      actualizarResumen();
      programarAutoguardado();
    });
  });

  contenedor.querySelectorAll('.btn-hallazgo-mas').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      const idx = Number(e.target.dataset.idx);
      hallazgos[idx].fallas++;
      renderizarHallazgos();
      renderizarElementos();
      actualizarResumen();
      programarAutoguardado();
    });
  });

  contenedor.querySelectorAll('.inp-hallazgo-fallas').forEach((inp) => {
    inp.addEventListener('change', (e) => {
      const idx = Number(e.target.dataset.idx);
      const valorIngresado = Number(e.target.value) || 0;
      hallazgos[idx].fallas = Math.max(0, valorIngresado);
      renderizarHallazgos();
      renderizarElementos();
      actualizarResumen();
      programarAutoguardado();
    });
  });

  // Descripción
  contenedor.querySelectorAll('.txt-desc').forEach((txt) => {
    txt.addEventListener('input', (e) => {
      hallazgos[Number(e.target.dataset.idx)].descripcion = e.target.value;
      programarAutoguardado();
    });
  });

  // Eliminar observación
  contenedor.querySelectorAll('.btn-del-hallazgo').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      hallazgos.splice(Number(e.target.dataset.idx), 1);
      renderizarHallazgos();
      renderizarElementos();
      actualizarResumen();
      programarAutoguardado();
    });
  });

  // Adjuntar / tomar foto
  contenedor.querySelectorAll('.inp-foto').forEach((inp) => {
    inp.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const idx = Number(e.target.dataset.idx);
      const configMosaico = TIPOS_MOSAICO[hallazgos[idx].tipoMosaico] || TIPOS_MOSAICO.vertical_3;

      if (hallazgos[idx].fotos.length >= configMosaico.maxFotos) {
        alert(`Este mosaico permite máximo ${configMosaico.maxFotos} fotos.`);
        e.target.value = '';
        return;
      }
      hallazgoRecorteActual = idx;
      abrirModalRecorte(file);
      e.target.value = '';
    });
  });

  // Abrir visor al tocar la miniatura de foto
  contenedor.querySelectorAll('.foto-thumb').forEach((thumb) => {
    thumb.addEventListener('click', (e) => {
      if (e.target.closest('.btn-del-foto')) return;
      const hIdx = Number(thumb.dataset.hidx);
      const fIdx = Number(thumb.dataset.fidx);
      abrirVisorFoto(hIdx, fIdx);
    });
  });

  // Al eliminar una foto
  contenedor.querySelectorAll('.btn-del-foto').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const hIdx = Number(e.target.dataset.hidx);
      const fIdx = Number(e.target.dataset.fidx);
      const [fotoIdEliminada] = hallazgos[hIdx].fotos.splice(fIdx, 1);
      if (fotoIdEliminada) await eliminarFotoBorrador(fotoIdEliminada);
      renderizarHallazgos();
      programarAutoguardado();
    });
  });
}

// =========================================================================
// VISOR DE FOTOS EN PANTALLA COMPLETA
// =========================================================================
function abrirVisorFoto(hIdx, fIdx) {
  const fotos = hallazgos[hIdx]?.fotos || [];
  if (!fotos.length) return;
  visorEstado = { hIdx, fIdx };
  actualizarVisorFoto();
  document.getElementById('modal-visor').classList.remove('hidden');
}

function cerrarVisorFoto() {
  document.getElementById('modal-visor').classList.add('hidden');
  document.getElementById('imagen-visor').src = '';
  visorEstado = { hIdx: null, fIdx: 0 };
}

function redimensionarImagen(dataUrl, maxLado = 1600, calidad = 0.8) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      let { width, height } = img;
      if (width > maxLado || height > maxLado) {
        if (width >= height) {
          height = Math.round((height * maxLado) / width);
          width = maxLado;
        } else {
          width = Math.round((width * maxLado) / height);
          height = maxLado;
        }
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, width, height);
      resolve(canvas.toDataURL('image/jpeg', calidad));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

function actualizarVisorFoto() {
  const fotos = hallazgos[visorEstado.hIdx]?.fotos || [];
  if (!fotos.length) {
    cerrarVisorFoto();
    return;
  }
  const total = fotos.length;
  visorEstado.fIdx = (visorEstado.fIdx + total) % total;
  const fotoId = fotos[visorEstado.fIdx];
  document.getElementById('imagen-visor').src = fotosRecortadasCache.get(fotoId) || '';
  document.getElementById('visor-contador').textContent = `${visorEstado.fIdx + 1} / ${total}`;

  const mostrarFlechas = total > 1;
  document.getElementById('btn-visor-anterior').classList.toggle('hidden', !mostrarFlechas);
  document.getElementById('btn-visor-siguiente').classList.toggle('hidden', !mostrarFlechas);
}

function iniciarCropperConDataUrl(dataUrl, aspectRatio) {
  const img = document.getElementById('imagen-a-recortar');
  img.src = dataUrl;
  document.getElementById('modal-recorte').classList.remove('hidden');

  if (cropper) cropper.destroy();
  cropper = new Cropper(img, {
    aspectRatio,
    viewMode: 1,
    dragMode: 'move',
    autoCropArea: 0.95,
    cropBoxResizable: false,
    cropBoxMovable: false,
    toggleDragModeOnDblclick: false,
    responsive: true
  });
}

function abrirModalRecorte(file) {
  const hallazgo = hallazgos[hallazgoRecorteActual];
  const configMosaico = TIPOS_MOSAICO[hallazgo?.tipoMosaico] || TIPOS_MOSAICO.vertical_3;
  fotoIdEditandoActual = null;

  const reader = new FileReader();
  reader.onload = async (ev) => {
    fotoOriginalRecorteActual = await redimensionarImagen(ev.target.result, 1600, 0.8);
    iniciarCropperConDataUrl(fotoOriginalRecorteActual, configMosaico.aspectRatio);
  };
  reader.readAsDataURL(file);
}

async function abrirEdicionFotoActual() {
  const { hIdx, fIdx } = visorEstado;
  if (hIdx === null) return;
  const fotoId = hallazgos[hIdx]?.fotos?.[fIdx];
  if (!fotoId) return;

  const registro = await obtenerFotoBorrador(fotoId);
  if (!registro) return;

  cerrarVisorFoto();
  hallazgoRecorteActual = hIdx;
  fotoIdEditandoActual = fotoId;
  fotoOriginalRecorteActual = registro.original || registro.recortada;

  const configMosaico = TIPOS_MOSAICO[hallazgos[hIdx].tipoMosaico] || TIPOS_MOSAICO.vertical_3;
  iniciarCropperConDataUrl(fotoOriginalRecorteActual, configMosaico.aspectRatio);
}

function cerrarModalRecorte() {
  document.getElementById('modal-recorte').classList.add('hidden');
  if (cropper) {
    cropper.destroy();
    cropper = null;
  }
  fotoIdEditandoActual = null;
  fotoOriginalRecorteActual = null;
}

async function confirmarRecorte() {
  if (!cropper || hallazgoRecorteActual === null) return;
  const hallazgo = hallazgos[hallazgoRecorteActual];
  const configMosaico = TIPOS_MOSAICO[hallazgo.tipoMosaico] || TIPOS_MOSAICO.vertical_3;

  const canvas = cropper.getCroppedCanvas({
    width: configMosaico.width,
    height: configMosaico.height,
    imageSmoothingQuality: 'high'
  });
  const recortadaDataUrl = canvas.toDataURL('image/jpeg', 0.85);
  const originalDataUrl = fotoOriginalRecorteActual || recortadaDataUrl;

  if (fotoIdEditandoActual) {
    await guardarFotoBorrador(fotoIdEditandoActual, originalDataUrl, recortadaDataUrl);
  } else {
    if (hallazgo.fotos.length >= configMosaico.maxFotos) {
      cerrarModalRecorte();
      return;
    }
    const nuevoId = `foto_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await guardarFotoBorrador(nuevoId, originalDataUrl, recortadaDataUrl);
    hallazgo.fotos.push(nuevoId);
  }

  cerrarModalRecorte();
  renderizarHallazgos();
  await guardarBorradorLocal();
}

// =========================================================================
// EMPAQUETADO Y ENVÍO A GOOGLE DRIVE (VÍA APPS SCRIPT)
// =========================================================================
function construirPaqueteInspeccion() {
  const inspector = document.getElementById('inspector').value.trim();
  const estacion = document.getElementById('estacion').value;
  const fechaTexto = document.getElementById('fecha').value.trim() || obtenerFechaHoyDMY();

  if (!inspector || !fechaTexto) {
    alert('Por favor completa el nombre del inspector y la fecha.');
    return null;
  }

  const resultados = calcularResultados();

  // Validación suave: advierte si hay calificación > 0 con 0 fallas registradas, sin bloquear
  const elementosSinFallas = estadoElementos.filter(
    (el) => el.calificacion > 0 && el.fallas < 1
  );
  if (elementosSinFallas.length > 0) {
    const nombres = elementosSinFallas.map((el) => el.nombre).join(', ');
    const continuar = confirm(
      `Aviso: marcaste calificación mayor a 0 en (${nombres}), pero tienen 0 fallas acumuladas en las observaciones.\n\n¿Deseas finalizar de todas formas?`
    );
    if (!continuar) return null;
  }

  const observacionesSinFoto = hallazgos
    .map((h, idx) => ({ numero: idx + 1, fotos: h.fotos.length }))
    .filter((item) => item.fotos < 1);

  if (observacionesSinFoto.length > 0) {
    const lista = observacionesSinFoto.map((item) => `#${item.numero}`).join(', ');
    alert(`Todas las observaciones requieren al menos 1 foto. Agrega una foto en la observación: ${lista}.`);
    return null;
  }

  const ahora = new Date();
  const { semana, anioISO } = obtenerSemanaISO(ahora);
  const semanaTexto = `S${String(semana).padStart(2, '0')}`;
  const nombreCarpeta = `${anioISO}_${semanaTexto}_${estacion}_${inspector}`;

  const fotosArchivos = [];
  const hallazgosLimpios = hallazgos.map((h, hIdx) => {
    const nombresFotos = h.fotos.map((fotoId, fIdx) => {
      const nombreArchivo = `h${String(hIdx + 1).padStart(2, '0')}_f${String(fIdx + 1).padStart(2, '0')}.jpg`;
      const dataUrl = fotosRecortadasCache.get(fotoId) || '';
      fotosArchivos.push({ nombreArchivo, dataUrl });
      return nombreArchivo;
    });
    return {
      elemento: h.elemento,
      tipo_mosaico: h.tipoMosaico || 'vertical_3',
      fallas: Math.max(0, Number(h.fallas) || 0),
      descripcion: h.descripcion.trim(),
      fotos: nombresFotos
    };
  });

  const jsonDatos = {
    inspector,
    estacion,
    fecha: fechaTexto,
    semana,
    anio_iso: anioISO,
    elementos: estadoElementos,
    resultados,
    hallazgos: hallazgosLimpios
  };

  return {
    id: nombreCarpeta,
    nombreCarpeta,
    jsonDatos,
    fotosArchivos
  };
}

async function subirPaqueteAGoogleDrive(paquete) {
  let scriptUrl = localStorage.getItem('script_url_aseo');
  let tokenEquipo = localStorage.getItem('token_equipo_aseo');

  if (!scriptUrl) {
    scriptUrl = prompt('Tablet sin configurar. Pega la URL del servidor (termina en /exec):');
    if (!scriptUrl) throw new Error('Envío cancelado: falta configurar la URL del servidor.');
    localStorage.setItem('script_url_aseo', scriptUrl.trim());
  }

  if (!tokenEquipo) {
    tokenEquipo = prompt('Ingresa la clave de autorización del equipo (solo se pide una vez):');
    if (!tokenEquipo) throw new Error('Envío cancelado: falta la clave del equipo.');
    localStorage.setItem('token_equipo_aseo', tokenEquipo.trim());
  }

  const payloadConToken = {
    ...paquete,
    token: tokenEquipo.trim()
  };

  const response = await fetch(scriptUrl.trim(), {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain;charset=utf-8'
    },
    body: JSON.stringify(payloadConToken)
  });

  if (!response.ok) {
    throw new Error('Error de red al conectar con Google Drive.');
  }

  const resultado = await response.json();
  if (resultado.status !== 'ok') {
    if (String(resultado.mensaje).includes('no autorizado')) {
      localStorage.removeItem('token_equipo_aseo');
    }
    const error = new Error(resultado.mensaje || 'Error interno en Google Apps Script.');
    if (resultado.status === 'duplicado') {
      error.esDuplicado = true;
    }
    throw error;
  }
}

async function descargarRespaldoZip(paquete) {
  if (typeof JSZip === 'undefined') {
    console.warn('JSZip no está disponible; se omite la descarga automática del respaldo.');
    return false;
  }

  const zip = new JSZip();
  const carpetaZip = zip.folder(paquete.nombreCarpeta);

  carpetaZip.file('inspeccion.json', JSON.stringify(paquete.jsonDatos, null, 2));

  if (Array.isArray(paquete.fotosArchivos)) {
    paquete.fotosArchivos.forEach((foto) => {
      const base64Data = foto.dataUrl.split(',')[1];
      carpetaZip.file(foto.nombreArchivo, base64Data, { base64: true });
    });
  }

  const blob = await zip.generateAsync({
    type: 'blob',
    compression: 'STORE'
  });

  const url = URL.createObjectURL(blob);
  const enlace = document.createElement('a');
  enlace.href = url;
  enlace.download = `${paquete.nombreCarpeta}.zip`;
  document.body.appendChild(enlace);
  enlace.click();
  document.body.removeChild(enlace);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return true;
}

async function finalizarYEnviar() {
  const paquete = construirPaqueteInspeccion();
  if (!paquete) return;

  const btn = document.getElementById('btn-guardar-enviar');
  btn.disabled = true;
  btn.textContent = 'Generando respaldo local...';

  let respaldoDescargado = false;
  try {
    respaldoDescargado = await descargarRespaldoZip(paquete);
  } catch (errZip) {
    console.error('Error generando respaldo ZIP:', errZip);
  }

  const notaRespaldo = respaldoDescargado
    ? `\n\nRespaldo local guardado en Descargas: ${paquete.nombreCarpeta}.zip`
    : '';

  btn.textContent = 'Subiendo a Google Drive...';

  try {
    if (navigator.onLine) {
      await subirPaqueteAGoogleDrive(paquete);
      alert(`¡Éxito! Inspección de ${paquete.jsonDatos.estacion} guardada en Google Drive.${notaRespaldo}`);
    } else {
      await guardarEnColaLocal(paquete);
      await actualizarContadorPendientes();
      alert(`Sin conexión: la inspección quedó guardada en la tablet y podrás subirla apenas vuelva internet.${notaRespaldo}`);
    }
    marcarEstacionHechaLocal(paquete.jsonDatos.estacion);
    await actualizarEstadoEstaciones();
    await reiniciarFormulario();
  } catch (err) {
    console.error(err);
    if (err.esDuplicado) {
      alert(`Inspección bloqueada: ${err.message}${notaRespaldo}`);
      return;
    }
    await guardarEnColaLocal(paquete);
    await actualizarContadorPendientes();
    await reiniciarFormulario();
    alert(`No se pudo subir ahora (${err.message}), pero quedó guardada en la cola de la tablet.${notaRespaldo}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Finalizar';
  }
}

async function sincronizarPendientes() {
  const pendientes = await obtenerPendientes();
  if (pendientes.length === 0) return;

  for (const p of pendientes) {
    try {
      await subirPaqueteAGoogleDrive(p);
      marcarEstacionHechaLocal(p.jsonDatos.estacion);
      await eliminarPendiente(p.id);
    } catch (err) {
      if (err.esDuplicado) {
        await eliminarPendiente(p.id);
        alert(`Se descartó de la cola porque ya estaba registrada en Drive: ${err.message}`);
        continue;
      }
      alert(`Error sincronizando ${p.nombreCarpeta}: ${err.message}`);
      break;
    }
  }
  await actualizarContadorPendientes();
  await actualizarEstadoEstaciones();
  alert('Sincronización completada.');
}

async function reiniciarFormulario() {
  await limpiarBorradorLocal();
  inicializarFecha();

  const hechas = new Set(obtenerHechasLocales(obtenerClaveSemanaActual().clave));
  const siguientePendiente = ESTACIONES_LISTA.find((est) => !hechas.has(est)) || 'T1';
  seleccionarEstacionUI(siguientePendiente, false);

  estadoElementos = ELEMENTOS_BASE.map((nombre) => ({ nombre, calificacion: 0, fallas: 0 }));
  inicializarHallazgosPorDefecto();
  renderizarHallazgos();
  renderizarElementos();
  actualizarResumen();
}

function configurarEventos() {
  document.getElementById('inspector').addEventListener('input', programarAutoguardado);
  document.querySelectorAll('.estacion-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      seleccionarEstacionUI(btn.dataset.est, true);
    });
  });

  // Botones agregar observación (arriba, abajo y panel flotante)
  document.getElementById('btn-agregar-hallazgo').addEventListener('click', () => agregarHallazgo(true, true));
  document.getElementById('btn-agregar-hallazgo-abajo').addEventListener('click', () => agregarHallazgo(true, true));
  document.getElementById('btn-float-agregar').addEventListener('click', () => agregarHallazgo(true, true));

  // Panel flotante colapsable
  const btnToggleFlotante = document.getElementById('btn-toggle-flotante');
  const cuerpoFlotante = document.getElementById('panel-flotante-cuerpo');
  btnToggleFlotante.addEventListener('click', () => {
    const oculto = cuerpoFlotante.classList.toggle('hidden');
    btnToggleFlotante.textContent = oculto ? 'Panel rápido ▲' : 'Ocultar ▼';
    btnToggleFlotante.setAttribute('aria-expanded', String(!oculto));
  });

  document.getElementById('btn-ir-arriba').addEventListener('click', () => {
    document.getElementById('seccion-evaluacion').scrollIntoView({ behavior: 'smooth' });
  });

  document.getElementById('btn-ir-abajo').addEventListener('click', () => {
    document.getElementById('seccion-acciones').scrollIntoView({ behavior: 'smooth' });
  });

  // Modal recorte
  document.getElementById('btn-confirmar-recorte').addEventListener('click', confirmarRecorte);
  document.getElementById('btn-cancelar-recorte').addEventListener('click', cerrarModalRecorte);

  // Modal visor de fotos
  document.getElementById('btn-cerrar-visor').addEventListener('click', cerrarVisorFoto);
  document.getElementById('btn-editar-foto-visor').addEventListener('click', abrirEdicionFotoActual);
  document.getElementById('btn-visor-anterior').addEventListener('click', () => {
    visorEstado.fIdx--;
    actualizarVisorFoto();
  });
  document.getElementById('btn-visor-siguiente').addEventListener('click', () => {
    visorEstado.fIdx++;
    actualizarVisorFoto();
  });
  document.getElementById('modal-visor').addEventListener('click', (e) => {
    if (e.target.id === 'modal-visor') cerrarVisorFoto();
  });

  // Acciones finales
  document.getElementById('btn-guardar-enviar').addEventListener('click', finalizarYEnviar);
  document.getElementById('btn-sincronizar-todo').addEventListener('click', sincronizarPendientes);
  document.getElementById('btn-limpiar').addEventListener('click', async () => {
    if (confirm('¿Seguro que deseas borrar todo el borrador actual?')) {
      await reiniciarFormulario();
    }
  });
}