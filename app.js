// =========================================================================
// CONFIGURACIÓN DE GOOGLE APPS SCRIPT (RECEPTOR EN GOOGLE DRIVE)
// =========================================================================

const ELEMENTOS_BASE = [
  'Piso',
  'Columnas',
  'Paredes',
  'Vidrios',
  'Techos',
  'Cubiertas',
  'Fachadas',
  'Componentes EEM'
];

// Estado de la aplicación
let estadoElementos = ELEMENTOS_BASE.map((nombre) => ({
  nombre,
  calificacion: 0,
  fallas: 0
}));
let hallazgos = [];
let cropper = null;
let hallazgoRecorteActual = null;
let timerAutoguardado = null;

// =========================================================================
// INICIALIZACIÓN Y RECUPERACIÓN DE BORRADOR
// =========================================================================
document.addEventListener('DOMContentLoaded', async () => {
  procesarConfiguracionInicial();
  registrarServiceWorker();
  inicializarFecha();

  const borradorRecuperado = await cargarBorradorLocal();
  if (borradorRecuperado) {
    document.getElementById('inspector').value = borradorRecuperado.inspector || '';
    document.getElementById('estacion').value = borradorRecuperado.estacion || 'T1';
    if (borradorRecuperado.fecha) {
      document.getElementById('fecha').value = borradorRecuperado.fecha;
    }
    if (Array.isArray(borradorRecuperado.elementos) && borradorRecuperado.elementos.length === ELEMENTOS_BASE.length) {
      estadoElementos = borradorRecuperado.elementos;
    }
    if (Array.isArray(borradorRecuperado.hallazgos) && borradorRecuperado.hallazgos.length > 0) {
      hallazgos = borradorRecuperado.hallazgos;
    } else {
      agregarHallazgo(false);
    }
  } else {
    agregarHallazgo(false);
  }

  renderizarElementos();
  renderizarHallazgos();
  actualizarResumen();
  configurarEventos();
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

  // Limpia los parámetros de la barra de direcciones para no dejarlos a la vista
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

function inicializarFecha() {
  const hoy = new Date().toISOString().split('T')[0];
  document.getElementById('fecha').value = hoy;
}

function verificarEstadoRed() {
  const badge = document.getElementById('estado-red');
  const actualizar = () => {
    if (navigator.onLine) {
      badge.textContent = 'En línea';
      badge.className = 'badge online';
    } else {
      badge.textContent = 'Sin conexión (Modo offline)';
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
    const req = indexedDB.open('InspeccionesAseoDB', 2);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('pendientes')) {
        db.createObjectStore('pendientes', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('borrador_actual')) {
        db.createObjectStore('borrador_actual', { keyPath: 'clave' });
      }
    };
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror = (e) => reject(e.target.error);
  });
}

function programarAutoguardado() {
  const badge = document.getElementById('estado-guardado');
  if (badge) badge.textContent = 'Guardando borrador...';

  clearTimeout(timerAutoguardado);
  timerAutoguardado = setTimeout(async () => {
    await guardarBorradorLocal();
    if (badge) {
      const hora = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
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

async function limpiarBorradorLocal() {
  const db = await abrirDB();
  return new Promise((resolve) => {
    const tx = db.transaction('borrador_actual', 'readwrite');
    tx.objectStore('borrador_actual').delete('activo');
    tx.oncomplete = () => resolve();
  });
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
function renderizarElementos() {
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
        <div class="fallas-counter">
          <button type="button" class="btn-menos" data-idx="${idx}">-</button>
          <input type="number" min="0" value="${el.fallas}" data-idx="${idx}" class="input-fallas" />
          <button type="button" class="btn-mas" data-idx="${idx}">+</button>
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

  contenedor.querySelectorAll('.btn-menos').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      const idx = Number(e.target.dataset.idx);
      if (estadoElementos[idx].fallas > 0) estadoElementos[idx].fallas--;
      renderizarElementos();
      actualizarResumen();
      programarAutoguardado();
    });
  });

  contenedor.querySelectorAll('.btn-mas').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      const idx = Number(e.target.dataset.idx);
      estadoElementos[idx].fallas++;
      renderizarElementos();
      actualizarResumen();
      programarAutoguardado();
    });
  });

  contenedor.querySelectorAll('.input-fallas').forEach((inp) => {
    inp.addEventListener('change', (e) => {
      const idx = Number(e.target.dataset.idx);
      estadoElementos[idx].fallas = Math.max(0, Number(e.target.value) || 0);
      actualizarResumen();
      programarAutoguardado();
    });
  });
}

function calcularResultados() {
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
  const criticos =
    maxCalif === 0
      ? 'Ninguno'
      : estadoElementos
          .filter((e) => e.calificacion === maxCalif)
          .map((e) => e.nombre)
          .join(', ');

  return { porcentaje, categoria, totalFallas, criticos };
}

function actualizarResumen() {
  const { porcentaje, categoria, totalFallas, criticos } = calcularResultados();
  document.getElementById('res-calificacion').textContent = `${porcentaje}% - ${categoria}`;
  document.getElementById('res-fallas').textContent = totalFallas;
  document.getElementById('res-critico').textContent = criticos;
}

// =========================================================================
// HALLAZGOS, DICTADO POR VOZ/S-PEN Y RECORTE DE FOTOS
// =========================================================================
function agregarHallazgo(guardar = true) {
  hallazgos.push({
    id: Date.now() + Math.random(),
    elemento: ELEMENTOS_BASE[0],
    descripcion: '',
    fotos: []
  });
  renderizarHallazgos();
  if (guardar) programarAutoguardado();
}

function renderizarHallazgos() {
  const contenedor = document.getElementById('lista-hallazgos');
  contenedor.innerHTML = '';

  hallazgos.forEach((h, idx) => {
    const card = document.createElement('div');
    card.className = 'hallazgo-card';
    card.innerHTML = `
      <div class="hallazgo-header">
        <strong>Hallazgo #${idx + 1}</strong>
        <select class="sel-elemento-hallazgo" data-idx="${idx}" style="max-width: 220px;">
          ${ELEMENTOS_BASE.map(
            (el) => `<option value="${el}" ${h.elemento === el ? 'selected' : ''}>${el}</option>`
          ).join('')}
        </select>
        <button type="button" class="btn btn-danger btn-del-hallazgo" data-idx="${idx}">Eliminar</button>
      </div>
      <textarea class="txt-desc" data-idx="${idx}" placeholder="Toca aquí y usa el micrófono del teclado para dictar la observación o escribe con el S Pen...">${h.descripcion}</textarea>
      <div style="margin-top: 10px; display: flex; gap: 10px; flex-wrap: wrap;">
        <label class="btn btn-sec">
          📷 Tomar foto
          <input type="file" accept="image/*" capture="environment" class="inp-foto" data-idx="${idx}" hidden />
        </label>
        <label class="btn btn-sec">
          🖼️ Galería
          <input type="file" accept="image/*" class="inp-foto" data-idx="${idx}" hidden />
        </label>
      </div>
      <div class="fotos-preview">
        ${h.fotos
          .map(
            (foto, fIdx) => `
          <div class="foto-thumb">
            <img src="${foto}" alt="Foto ${fIdx + 1}" />
            <button type="button" class="btn-del-foto" data-hidx="${idx}" data-fidx="${fIdx}">×</button>
          </div>`
          )
          .join('')}
      </div>
    `;
    contenedor.appendChild(card);
  });

  contenedor.querySelectorAll('.sel-elemento-hallazgo').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      hallazgos[Number(e.target.dataset.idx)].elemento = e.target.value;
      programarAutoguardado();
    });
  });

  contenedor.querySelectorAll('.txt-desc').forEach((txt) => {
    txt.addEventListener('input', (e) => {
      hallazgos[Number(e.target.dataset.idx)].descripcion = e.target.value;
      programarAutoguardado();
    });
  });

  contenedor.querySelectorAll('.btn-del-hallazgo').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      hallazgos.splice(Number(e.target.dataset.idx), 1);
      renderizarHallazgos();
      programarAutoguardado();
    });
  });

  contenedor.querySelectorAll('.inp-foto').forEach((inp) => {
    inp.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file) return;
      hallazgoRecorteActual = Number(e.target.dataset.idx);
      abrirModalRecorte(file);
      e.target.value = '';
    });
  });

  contenedor.querySelectorAll('.btn-del-foto').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      const hIdx = Number(e.target.dataset.hidx);
      const fIdx = Number(e.target.dataset.fidx);
      hallazgos[hIdx].fotos.splice(fIdx, 1);
      renderizarHallazgos();
      programarAutoguardado();
    });
  });
}

function abrirModalRecorte(file) {
  const reader = new FileReader();
  reader.onload = (ev) => {
    const img = document.getElementById('imagen-a-recortar');
    img.src = ev.target.result;
    document.getElementById('modal-recorte').classList.remove('hidden');

    if (cropper) cropper.destroy();
    cropper = new Cropper(img, {
      viewMode: 1,
      autoCropArea: 0.95,
      responsive: true
    });
  };
  reader.readAsDataURL(file);
}

function cerrarModalRecorte() {
  document.getElementById('modal-recorte').classList.add('hidden');
  if (cropper) {
    cropper.destroy();
    cropper = null;
  }
}

async function confirmarRecorte() {
  if (!cropper || hallazgoRecorteActual === null) return;
  const canvas = cropper.getCroppedCanvas({ maxWidth: 1280, maxHeight: 1280 });
  const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
  hallazgos[hallazgoRecorteActual].fotos.push(dataUrl);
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
  const fecha = document.getElementById('fecha').value;

  if (!inspector || !fecha) {
    alert('Por favor completa el nombre del inspector y la fecha.');
    return null;
  }

  const resultados = calcularResultados();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const nombreCarpeta = `${fecha}_${estacion}_${inspector.replace(/\s+/g, '_')}_${timestamp.slice(11, 16)}`;

  const fotosArchivos = [];
  const hallazgosLimpios = hallazgos
    .filter((h) => h.descripcion.trim() !== '' || h.fotos.length > 0)
    .map((h, hIdx) => {
      const nombresFotos = h.fotos.map((dataUrl, fIdx) => {
        const nombreArchivo = `h${String(hIdx + 1).padStart(2, '0')}_f${String(fIdx + 1).padStart(2, '0')}.jpg`;
        fotosArchivos.push({ nombreArchivo, dataUrl });
        return nombreArchivo;
      });
      return {
        elemento: h.elemento,
        descripcion: h.descripcion.trim(),
        fotos: nombresFotos
      };
    });

  const jsonDatos = {
    inspector,
    estacion,
    fecha,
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
    throw new Error(resultado.mensaje || 'Error interno en Google Apps Script.');
  }
}

async function finalizarYEnviar() {
  const paquete = construirPaqueteInspeccion();
  if (!paquete) return;

  const btn = document.getElementById('btn-guardar-enviar');
  btn.disabled = true;
  btn.textContent = 'Subiendo a Google Drive...';

  try {
    if (navigator.onLine) {
      await subirPaqueteAGoogleDrive(paquete);
      alert(`¡Éxito! Inspección de ${paquete.jsonDatos.estacion} guardada en Google Drive.`);
    } else {
      await guardarEnColaLocal(paquete);
      await actualizarContadorPendientes();
      alert('Sin conexión: la inspección quedó guardada en la tablet y podrás subirla apenas vuelva internet.');
    }
    await reiniciarFormulario();
  } catch (err) {
    console.error(err);
    await guardarEnColaLocal(paquete);
    await actualizarContadorPendientes();
    await reiniciarFormulario();
    alert('No se pudo subir ahora (' + err.message + '), pero quedó guardada en la cola de la tablet.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Finalizar y enviar a la nube';
  }
}

async function sincronizarPendientes() {
  const pendientes = await obtenerPendientes();
  if (pendientes.length === 0) return;

  for (const p of pendientes) {
    try {
      await subirPaqueteAGoogleDrive(p);
      await eliminarPendiente(p.id);
    } catch (err) {
      alert(`Error sincronizando ${p.nombreCarpeta}: ${err.message}`);
      break;
    }
  }
  await actualizarContadorPendientes();
  alert('Sincronización completada.');
}

async function reiniciarFormulario() {
  await limpiarBorradorLocal();
  estadoElementos = ELEMENTOS_BASE.map((nombre) => ({ nombre, calificacion: 0, fallas: 0 }));
  hallazgos = [];
  renderizarElementos();
  agregarHallazgo(false);
  actualizarResumen();
}

function configurarEventos() {
  document.getElementById('inspector').addEventListener('input', programarAutoguardado);
  document.getElementById('estacion').addEventListener('change', programarAutoguardado);
  document.getElementById('fecha').addEventListener('change', programarAutoguardado);

  document.getElementById('btn-agregar-hallazgo').addEventListener('click', () => agregarHallazgo(true));
  document.getElementById('btn-confirmar-recorte').addEventListener('click', confirmarRecorte);
  document.getElementById('btn-cancelar-recorte').addEventListener('click', cerrarModalRecorte);
  document.getElementById('btn-rotar-izq').addEventListener('click', () => cropper && cropper.rotate(-90));

  document.querySelectorAll('.btn-aspect').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      if (!cropper) return;
      const ratio = parseFloat(e.target.dataset.ratio);
      cropper.setAspectRatio(isNaN(ratio) ? NaN : ratio);
    });
  });

  document.getElementById('btn-guardar-enviar').addEventListener('click', finalizarYEnviar);
  document.getElementById('btn-sincronizar-todo').addEventListener('click', sincronizarPendientes);
  document.getElementById('btn-limpiar').addEventListener('click', async () => {
    if (confirm('¿Seguro que deseas borrar todo el borrador actual?')) {
      await reiniciarFormulario();
    }
  });
}