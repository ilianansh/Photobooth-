(() => {
  'use strict';

  const POSES = 4;
  const S = 24; // Canvas pixels per millimetre of the print.
  const PEN_WIDTH = 16;
  const FRAME_COLORS = ['#f5f1e8', '#ffffff', '#111111', '#f7b6c8', '#b8e0c8', '#bcd4f5'];
  const PEN_COLORS = ['#111111', '#e63946', '#2a9d8f', '#f4a261', '#ffffff'];

  const $ = (sel) => document.querySelector(sel);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clamp = (v) => Math.min(1, Math.max(0, v));
  const slots = (value) => ({ host: Array(POSES).fill(value), guest: Array(POSES).fill(value) });

  const el = {
    landing: $('#landing'),
    studio: $('#studio'),
    startBtn: $('#startBtn'),
    stars: $('#stars'),
    title: $('#title'),
    text: $('#text'),
    cameraPanel: $('#cameraPanel'),
    video: $('#video'),
    photoPreview: $('#photoPreview'),
    reviewHint: $('#reviewHint'),
    countdown: $('#countdown'),
    activateBtn: $('#activateBtn'),
    shootBtn: $('#shootBtn'),
    keepBtn: $('#keepBtn'),
    retakeBtn: $('#retakeBtn'),
    remakeBtn: $('#remakeBtn'),
    shareBtn: $('#shareBtn'),
    finishBtn: $('#finishBtn'),
    error: $('#error'),
    canvas: $('#strip'),
    finalBar: $('#finalBar'),
    modifyBtn: $('#modifyBtn'),
    saveBtn: $('#saveBtn'),
    printBtn: $('#printBtn'),
    paper: $('#paper'),
    editTools: $('#editTools'),
    frameSwatches: $('#frameSwatches'),
    penSwatches: $('#penSwatches'),
    undoBtn: $('#undoBtn'),
    doneEditBtn: $('#doneEditBtn'),
    themeBtn: $('#themeBtn'),
    printImg: $('#printImg'),
    pageSize: $('#pageSize'),
  };
  const ctx = el.canvas.getContext('2d');
  const { width: W, height: H } = el.canvas;

  const app = {
    id: null,
    token: null,
    role: null,
    inviteToken: null,
    frameColor: FRAME_COLORS[0],
    finished: false,
    guestJoined: false,
    versions: slots(0),
    loaded: slots(-1),
    bitmaps: slots(null),
    strokes: [],
    ws: null,
    stream: null,
    shooting: false,
    pendingPhoto: null,
    savingPhoto: false,
    modify: false,
    penColor: PEN_COLORS[0],
  };

  // ---------- Storage (per session, per browser) ----------
  const storeKey = (id) => `photobooth:${id}`;
  const readStored = (id) => {
    try { return JSON.parse(localStorage.getItem(storeKey(id))); } catch { return null; }
  };
  const writeStored = (id, value) => localStorage.setItem(storeKey(id), JSON.stringify(value));

  // ---------- UI helpers ----------
  function setError(msg) {
    el.error.textContent = msg || '';
    el.error.hidden = !msg;
  }

  function showLanding() {
    el.landing.hidden = false;
    el.studio.hidden = true;
  }

  function showStudio() {
    el.landing.hidden = true;
    el.studio.hidden = false;
    renderAll();
  }

  function initTheme() {
    applyTheme(localStorage.getItem('photobooth:theme') === 'dark');
  }

  function applyTheme(dark) {
    document.body.classList.toggle('dark', dark);
    el.themeBtn.setAttribute('aria-pressed', String(dark));
  }

  function toggleTheme() {
    const dark = !document.body.classList.contains('dark');
    localStorage.setItem('photobooth:theme', dark ? 'dark' : 'light');
    applyTheme(dark);
  }

  // Copy taken from the Figma frames.
  function copyFor(done, hostDone, guestDone) {
    if (app.finished && app.modify) {
      return { stars: 2, title: 'MAKE IT YOURS !', text: 'Pick a frame colour or draw on your POLAROID.' };
    }
    if (app.finished) {
      return { stars: 3, title: 'AAANNND DONE !', text: 'Look at you two, looking cute together!' };
    }
    if (app.role === 'host') {
      if (!done) {
        return { stars: 2, title: 'MAKE YOUR HALF !', text: 'Show us your pretty smile, make your best faces :)' };
      }
      if (!app.guestJoined) {
        return { stars: 1, title: 'YOUR HALF IS READY', text: 'Send the link to your friend so they complete your frame.' };
      }
      return guestDone
        ? { stars: 1, title: 'YOUR HALF IS READY', text: 'Your friend is ready. Waiting for them to press FINISH.' }
        : { stars: 1, title: 'YOUR HALF IS READY', text: 'Your friend is taking their photos.' };
    }
    // Guest
    if (!done) {
      return { stars: 2, title: 'YOUR HALF IS WAITING', text: 'your turn! Show us your prettiest smile :)' };
    }
    return hostDone
      ? { stars: 2, title: 'YOUR HALF IS WAITING', text: 'Press FINISH to complete the strip, or REMAKE to retake yours.' }
      : { stars: 2, title: 'YOUR HALF IS WAITING', text: "Waiting for your friend's photos." };
  }

  function renderUI() {
    if (!app.id) return;
    const mine = app.versions[app.role] || [];
    const myCount = mine.filter(Boolean).length;
    const done = myCount === POSES;
    const isHost = app.role === 'host';
    const hostDone = app.versions.host.every(Boolean);
    const guestDone = app.versions.guest.every(Boolean);
    const cam = !!app.stream;
    const reviewing = !!app.pendingPhoto;
    const busy = app.shooting || reviewing;

    const copy = copyFor(done, hostDone, guestDone);
    el.stars.textContent = '★'.repeat(copy.stars);
    el.title.textContent = copy.title;
    el.text.textContent = copy.text;

    el.studio.classList.toggle('finished', app.finished);
    el.cameraPanel.hidden = app.finished || !cam;
    el.video.hidden = reviewing;
    el.photoPreview.hidden = !reviewing;
    el.reviewHint.hidden = app.finished || !reviewing;
    el.finalBar.hidden = !app.finished;
    el.activateBtn.hidden = app.finished || cam || done;
    el.shootBtn.hidden = app.finished || !cam || done || reviewing;
    el.shootBtn.disabled = app.shooting;
    el.keepBtn.hidden = el.retakeBtn.hidden = app.finished || !reviewing;
    el.keepBtn.disabled = el.retakeBtn.disabled = app.savingPhoto;
    el.remakeBtn.hidden = app.finished || busy || myCount === 0;
    el.shareBtn.hidden = app.finished || busy || !isHost || !done;
    el.finishBtn.hidden = app.finished || busy || isHost || !done;
    el.finishBtn.disabled = !hostDone;
    renderEditTools();
  }

  function renderEditTools() {
    el.editTools.hidden = !(app.modify && app.finished);
    for (const b of el.frameSwatches.children) {
      b.classList.toggle('selected', b.dataset.color === app.frameColor);
    }
    for (const b of el.penSwatches.children) {
      b.classList.toggle('selected', b.dataset.color === app.penColor);
    }
  }

  function renderAll() {
    renderStrip();
    renderUI();
  }

  // ---------- Strip rendering ----------
  function drawCover(bmp, x, y, w, h) {
    const scale = Math.max(w / bmp.width, h / bmp.height);
    const sw = w / scale;
    const sh = h / scale;
    ctx.drawImage(bmp, (bmp.width - sw) / 2, (bmp.height - sh) / 2, sw, sh, x, y, w, h);
  }

  function drawStroke(st) {
    const pts = st.points;
    ctx.save();
    ctx.strokeStyle = st.color;
    ctx.fillStyle = st.color;
    ctx.lineWidth = st.width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0] * W, pts[0][1] * H, st.width / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(pts[0][0] * W, pts[0][1] * H);
      for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k][0] * W, pts[k][1] * H);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawSegment(a, b, color, width) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(a[0] * W, a[1] * H);
    ctx.lineTo(b[0] * W, b[1] * H);
    ctx.stroke();
    ctx.restore();
  }

  function renderStrip() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = app.frameColor;
    ctx.fillRect(0, 0, W, H);

    const sideMargin = 3 * S;
    const verticalMargin = 4 * S;
    const gap = 2 * S;
    const photoWidth = (W - 2 * sideMargin - gap) / 2;
    const photoHeight = (H - 2 * verticalMargin - (POSES - 1) * gap) / POSES;

    for (let i = 0; i < POSES; i++) {
      const y = verticalMargin + i * (photoHeight + gap);
      for (const side of ['host', 'guest']) {
        const x = side === 'host' ? sideMargin : sideMargin + photoWidth + gap;
        const bmp = app.bitmaps[side][i];
        if (bmp) {
          drawCover(bmp, x, y, photoWidth, photoHeight);
        } else {
          ctx.fillStyle = 'rgba(127, 127, 127, 0.15)';
          ctx.fillRect(x, y, photoWidth, photoHeight);
        }
      }
    }

    for (const st of app.strokes) drawStroke(st);
  }

  // ---------- Photos ----------
  function setBitmap(role, i, bmp) {
    const old = app.bitmaps[role][i];
    if (old && old !== bmp) old.close();
    app.bitmaps[role][i] = bmp;
  }

  async function fetchBitmap(role, i) {
    const res = await fetch(`/api/sessions/${app.id}/photos/${role}/${i}`, {
      headers: { 'X-Token': app.token },
      cache: 'no-store',
    });
    if (!res.ok) throw new Error('Photo could not be loaded.');
    return createImageBitmap(await res.blob());
  }

  async function syncImages() {
    const jobs = [];
    for (const role of ['host', 'guest']) {
      for (let i = 0; i < POSES; i++) {
        const v = app.versions[role][i];
        if (app.loaded[role][i] === v) continue;
        app.loaded[role][i] = v;
        if (!v) {
          setBitmap(role, i, null);
          continue;
        }
        jobs.push(
          fetchBitmap(role, i)
            .then((bmp) => {
              if (app.versions[role][i] === v) setBitmap(role, i, bmp);
              else bmp.close();
            })
            .catch(() => { app.loaded[role][i] = -1; })
        );
      }
    }
    await Promise.all(jobs);
    renderAll();
  }

  async function uploadPhoto(idx, blob) {
    const res = await fetch(`/api/sessions/${app.id}/photos/${idx}`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg', 'X-Token': app.token, 'X-Photo-Approved': 'true' },
      body: blob,
    });
    if (!res.ok) {
      throw new Error(res.status === 409
        ? 'This strip is already finished.'
        : 'The photo could not be saved. Please try again.');
    }
    const { version } = await res.json();
    const bmp = await createImageBitmap(blob);
    app.versions[app.role][idx] = version;
    app.loaded[app.role][idx] = version;
    setBitmap(app.role, idx, bmp);
    renderAll();
  }

  function captureFrame() {
    const v = el.video;
    if (!app.stream || !v.videoWidth) throw new Error('The camera is not ready yet.');
    const c = document.createElement('canvas');
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    const g = c.getContext('2d');
    g.translate(c.width, 0);
    g.scale(-1, 1);
    g.drawImage(v, 0, 0, c.width, c.height);
    return new Promise((resolve, reject) =>
      c.toBlob((b) => (b ? resolve(b) : reject(new Error('Capture failed.'))), 'image/jpeg', 0.92)
    );
  }

  // ---------- Camera ----------
  async function startCamera() {
    if (app.stream) return true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setError('This browser cannot use the camera here. Open the site over HTTPS or on localhost.');
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 960 } },
        audio: false,
      });
      app.stream = stream;
      el.video.srcObject = stream;
      await el.video.play();
      setError('');
      renderUI();
      return true;
    } catch (err) {
      const messages = {
        NotAllowedError: 'Camera access was denied. Allow the camera in your browser settings, then press TAKE PHOTOS again.',
        NotFoundError: 'No camera was found on this device.',
        NotReadableError: 'The camera is in use by another application.',
        OverconstrainedError: 'This camera does not support the required settings.',
      };
      setError(messages[err.name] || 'The camera could not be started.');
      renderUI();
      return false;
    }
  }

  function stopCamera() {
    discardPreview();
    if (app.stream) app.stream.getTracks().forEach((t) => t.stop());
    app.stream = null;
    el.video.srcObject = null;
    renderUI();
  }

  // ---------- WebSocket ----------
  function openSocket() {
    return new Promise((resolve, reject) => {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${location.host}/ws`);
      ws.onopen = () => resolve(ws);
      ws.onerror = () => reject(new Error('Cannot reach the server.'));
    });
  }

  async function joinSession(id, tokens) {
    let lastErr = new Error('Invalid session.');
    for (const token of tokens) {
      const ws = await openSocket();
      const first = await new Promise((resolve) => {
        ws.onmessage = (e) => resolve(JSON.parse(e.data));
        ws.onclose = () => resolve({ type: 'closed' });
        ws.send(JSON.stringify({ type: 'hello', sessionId: id, token }));
      });
      if (first.type === 'init') return { ws, init: first, token };
      ws.onclose = null;
      ws.close();
      lastErr = new Error(first.message || 'Invalid session.');
    }
    throw lastErr;
  }

  function attach(ws) {
    if (app.ws && app.ws !== ws) {
      app.ws.onclose = null;
      app.ws.close();
    }
    app.ws = ws;
    ws.onmessage = (e) => onMessage(JSON.parse(e.data));
    ws.onclose = () => {
      if (app.id) setTimeout(() => resume(0), 1500);
    };
  }

  async function resume(tries) {
    if (!app.id) return;
    if (tries > 20) {
      setError('Connection lost. Reload the page to reconnect.');
      return;
    }
    try {
      const { ws, init } = await joinSession(app.id, [app.token]);
      attach(ws);
      applyInit(init);
      setError('');
    } catch {
      setTimeout(() => resume(tries + 1), 3000);
    }
  }

  async function connect(id, tokens) {
    app.id = id;
    const { ws, init, token } = await joinSession(id, tokens);
    app.token = token;
    attach(ws);
    applyInit(init);
  }

  function send(msg) {
    if (app.ws && app.ws.readyState === WebSocket.OPEN) {
      app.ws.send(JSON.stringify(msg));
      return true;
    }
    setError('Connection lost. Reconnecting…');
    return false;
  }

  function applyInit(init) {
    app.role = init.role;
    if (init.inviteToken) app.inviteToken = init.inviteToken;
    app.strokes = init.strokes;
    app.loaded = slots(-1);
    applyState(init.state);
  }

  function applyState(st) {
    app.frameColor = st.frameColor;
    app.finished = st.finished;
    app.guestJoined = st.guestJoined;
    app.versions = st.photos;
    if (app.finished && app.stream) stopCamera();
    syncImages();
    renderAll();
  }

  function onMessage(msg) {
    switch (msg.type) {
      case 'state':
        applyState(msg.state);
        break;
      case 'stroke':
        app.strokes.push(msg.stroke);
        renderStrip();
        break;
      case 'undo':
        app.strokes = app.strokes.filter((s) => s.id !== msg.id);
        renderStrip();
        break;
      case 'frame':
        app.frameColor = msg.color;
        renderAll();
        break;
      case 'error':
        setError(msg.message);
        break;
    }
  }

  // ---------- Actions ----------
  async function onStart() {
    setError('');
    el.startBtn.disabled = true;
    try {
      const ok = await startCamera();
      if (!ok) return;

      const res = await fetch('/api/sessions', { method: 'POST' });
      if (!res.ok) throw new Error('Could not create a session. Please try again.');
      const data = await res.json();

      app.inviteToken = data.inviteToken;
      writeStored(data.id, { role: 'host', token: data.hostToken });
      history.pushState(null, '', `/s/${data.id}`);
      await connect(data.id, [data.hostToken]);
      showStudio();
    } catch (err) {
      setError(err.message);
      stopCamera();
    } finally {
      el.startBtn.disabled = false;
    }
  }

  async function onShoot() {
    if (app.shooting || app.pendingPhoto || app.finished || !app.stream) return;
    const idx = app.versions[app.role].findIndex((v) => !v);
    if (idx < 0) return;

    app.shooting = true;
    setError('');
    renderUI();
    try {
      for (let n = 3; n > 0; n--) {
        el.countdown.textContent = n;
        el.countdown.hidden = false;
        await sleep(1000);
      }
      el.countdown.hidden = true;
      const blob = await captureFrame();
      if (app.stream && !app.finished) {
        const url = URL.createObjectURL(blob);
        app.pendingPhoto = { idx, blob, url };
        el.photoPreview.src = url;
      }
    } catch (err) {
      setError(err.message);
    } finally {
      el.countdown.hidden = true;
      app.shooting = false;
      renderUI();
      if (app.pendingPhoto) el.keepBtn.focus();
    }
  }

  function discardPreview() {
    if (!app.pendingPhoto) return;
    URL.revokeObjectURL(app.pendingPhoto.url);
    app.pendingPhoto = null;
    el.photoPreview.removeAttribute('src');
  }

  async function onKeepPhoto() {
    if (!app.pendingPhoto || app.savingPhoto || app.finished) return;
    const { idx, blob } = app.pendingPhoto;
    app.savingPhoto = true;
    setError('');
    renderUI();
    try {
      await uploadPhoto(idx, blob);
      discardPreview();
      if (app.versions[app.role].every(Boolean)) stopCamera();
    } catch (err) {
      setError(err.message);
    } finally {
      app.savingPhoto = false;
      renderUI();
    }
  }

  function onRetakePhoto() {
    if (!app.pendingPhoto || app.savingPhoto) return;
    discardPreview();
    return onShoot();
  }

  async function onRemake() {
    if (!send({ type: 'remake' })) return;
    await startCamera();
  }

  function onFinish() {
    if (send({ type: 'finish' })) stopCamera();
  }

  async function onShare() {
    const url = `${location.origin}/s/${app.id}?k=${app.inviteToken}`;
    try {
      await navigator.clipboard.writeText(url);
      el.shareBtn.textContent = 'LINK COPIED';
      setTimeout(() => { el.shareBtn.textContent = 'SHARE THE LINK'; }, 2000);
    } catch {
      window.prompt('Copy this invitation link:', url);
    }
  }

  function toggleModify() {
    app.modify = !app.modify;
    el.modifyBtn.setAttribute('aria-pressed', String(app.modify));
    el.canvas.classList.toggle('editing', app.modify);
    renderUI();
  }

  function closeModify() {
    app.modify = false;
    el.modifyBtn.setAttribute('aria-pressed', 'false');
    el.canvas.classList.remove('editing');
    renderUI();
  }

  function savePng() {
    el.canvas.toBlob((blob) => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'photobooth-strip.png';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    }, 'image/png');
  }

  async function printStrip() {
    const letter = el.paper.value === 'letter';
    document.documentElement.style.setProperty('--sheet-w', letter ? '215.9mm' : '210mm');
    document.documentElement.style.setProperty('--sheet-h', letter ? '279.4mm' : '297mm');
    el.pageSize.textContent = `@page { size: ${letter ? 'letter' : 'A4'}; margin: 0; }`;
    el.printImg.style.width = `${W / S}mm`;
    el.printImg.src = el.canvas.toDataURL('image/png');
    try { await el.printImg.decode(); } catch { /* print anyway */ }
    window.print();
  }

  // ---------- Drawing (final screen, MODIFY mode) ----------
  let live = null;

  function norm(e) {
    const r = el.canvas.getBoundingClientRect();
    const x = clamp((e.clientX - r.left) / r.width);
    const y = clamp((e.clientY - r.top) / r.height);
    return [Math.round(x * 1e4) / 1e4, Math.round(y * 1e4) / 1e4];
  }

  function bindDrawing() {
    el.canvas.addEventListener('pointerdown', (e) => {
      if (!app.modify || !app.finished) return;
      el.canvas.setPointerCapture(e.pointerId);
      live = { id: e.pointerId, pts: [norm(e)], color: app.penColor };
    });

    el.canvas.addEventListener('pointermove', (e) => {
      if (!live || e.pointerId !== live.id) return;
      const p = norm(e);
      const last = live.pts[live.pts.length - 1];
      if (p[0] === last[0] && p[1] === last[1]) return;
      drawSegment(last, p, live.color, PEN_WIDTH);
      live.pts.push(p);
    });

    const endStroke = (e) => {
      if (!live || e.pointerId !== live.id) return;
      const pts = live.pts.slice(0, 1900);
      const color = live.color;
      live = null;
      if (pts.length === 1) pts.push(pts[0]);
      // The stroke is added to the shared state when the server echoes it back.
      send({ type: 'stroke', stroke: { color, width: PEN_WIDTH, points: pts } });
    };
    el.canvas.addEventListener('pointerup', endStroke);
    el.canvas.addEventListener('pointercancel', endStroke);
  }

  function buildSwatches() {
    const make = (container, colors, onPick) => {
      container.innerHTML = '';
      for (const c of colors) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'swatch';
        b.dataset.color = c;
        b.style.background = c;
        b.setAttribute('aria-label', c);
        b.onclick = () => onPick(c);
        container.append(b);
      }
    };
    make(el.frameSwatches, FRAME_COLORS, (c) => {
      app.frameColor = c;
      send({ type: 'frame', color: c });
      renderAll();
    });
    make(el.penSwatches, PEN_COLORS, (c) => {
      app.penColor = c;
      renderEditTools();
    });
  }

  // ---------- Boot ----------
  function bind() {
    buildSwatches();
    bindDrawing();
    el.startBtn.onclick = onStart;
    el.activateBtn.onclick = () => startCamera();
    el.shootBtn.onclick = onShoot;
    el.keepBtn.onclick = onKeepPhoto;
    el.retakeBtn.onclick = onRetakePhoto;
    el.remakeBtn.onclick = onRemake;
    el.shareBtn.onclick = onShare;
    el.finishBtn.onclick = onFinish;
    el.modifyBtn.onclick = toggleModify;
    el.doneEditBtn.onclick = closeModify;
    el.undoBtn.onclick = () => send({ type: 'undo' });
    el.saveBtn.onclick = savePng;
    el.printBtn.onclick = printStrip;
    el.themeBtn.onclick = toggleTheme;
    window.addEventListener('pagehide', () => { if (app.stream) stopCamera(); });
  }

  async function boot() {
    initTheme();
    bind();

    const m = location.pathname.match(/^\/s\/([A-Za-z0-9_-]+)\/?$/);
    if (!m) return showLanding();

    const id = m[1];
    const invite = new URLSearchParams(location.search).get('k');
    const stored = readStored(id);
    const tokens = [...new Set([stored && stored.token, invite].filter(Boolean))];

    if (!tokens.length) {
      showLanding();
      setError('This link is incomplete. Ask your friend for a new invitation link.');
      return;
    }

    try {
      await connect(id, tokens);
      writeStored(id, { role: app.role, token: app.token });
      history.replaceState(null, '', `/s/${id}`);
      showStudio();
    } catch {
      app.id = null;
      showLanding();
      setError('Could not join this session. The link may be invalid or expired, or the server is unreachable.');
    }
  }

  boot();
})();
