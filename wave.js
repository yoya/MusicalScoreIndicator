"use strict";

/*
 * bigvideo の曲で file に指定している「音声無しの波形+音量ゲージ」動画と同じ絵を
 * canvas (320x180) に描く。動画は次の ffmpeg で作っている:
 *
 *   [0:a]showspectrum=mode=combined:color=rainbow:scale=sqrt:fscale=log:slide=scroll:s=320x80:fps=$r,pad=320:180[ss];
 *   [0:a]aformat=channel_layouts=mono,showwaves=s=400x100:mode=line:scale=sqrt:colors=yellow:n=0.25[sw];
 *   [0:a]showvolume=w=100:h=50:b=4:o=v:t=0:v=0,pad=210:100[vs];
 *   [sw][vs]overlay=w[bg];
 *   [ss][bg]overlay=0:H-h[out]
 *
 * 描き方は 2 通り:
 *   事前計算データ (loadData / setupData): movie/wavedata.sh で曲設定ごとに作った WebP を
 *     再生位置で引いて描く。YouTube の曲にも使える
 *   リアルタイム解析 (setup): 再生中の音声を Web Audio で解析して描く。音声を取り出せる
 *     (同じオリジンの) 動画の時だけ。出力の遅れ (数十ミリ秒) の分だけ早く見える
 *
 * 配置 (320x180):
 *   y   0〜 80: スペクトル (showspectrum)。右端が最新で左へ流れる。下が低音
 *   y  80〜180: x 0〜200 波形 (showwaves)、x 210〜314 音量 (showvolume, L / R)
 *
 * showspectrum (libavfilter/avf_showspectrum.c の既定値を含めてなぞる):
 *   - 窓: ハン窓 160 サンプル (高さ 80 × 2)、重なり無し → 毎秒 sampleRate/160 列 (48kHz で 300 列)
 *   - 値: |FFT| / sqrt(Σ窓²) を 1e-6〜1 に収め、sqrt。0〜255 (× 256) にして扱う
 *   - 周波数軸 (fscale=log): 行 yy のビン位置 = (20·2^(yy·log2(nyq/20)/80) + 20)·80/nyq
 *   - 色: rainbow 表を線形補間した YUV を L/R で足し (combined)、BT.601 (フルレンジ) で RGB に
 * showwaves: L/R 平均、1 サンプル 1px で 200 サンプル (ffmpeg の出力を測った値)。
 *   高さ = sqrt(|値|) × 50、中心から線を引く (mode=line)
 * showvolume: L/R のピーク (線形) × 100px。色は高さの割合 p で (p, 1-p, 0)。
 *   前の絵は毎秒 1/10 ほどに薄れる (ffmpeg の出力を測った値)
 *
 * 音声の取り出しは audiotap.js (cqt.js と共有)。
 */

const liveWave = (() => {
    const W = 320, H = 180;
    const SPEC_H = 80;                         // showspectrum s=320x80
    const WIN = SPEC_H * 2;                    // 窓長 (= hop)
    const PANEL_Y = 80, PANEL_H = 100;         // 下段 (波形 + 音量)
    const WAVE_W = 200, WAVE_CY = PANEL_Y + 50, WAVE_A = 50;
    const VOL_X = 210, VOL_W = 50, VOL_GAP = 4, VOL_H = 100;
    const VOL_END = VOL_X + VOL_W * 2 + VOL_GAP;  // 314: ここから右は pad の黒
    const VOL_FADE = 2.4;                      // 1 秒で exp(-2.4) ≒ 0.09 に薄れる
    const PANEL_BG = "rgb(16,16,16)";
    const TD_SIZE = 4096;                      // AnalyserNode の時間波形の長さ
    const MAX_COLS = Math.floor(TD_SIZE / WIN);

    // avf_showspectrum.c の RAINBOW (a, y, u, v)
    const RAINBOW = [
	[0,    0,        0,               0],
	[0.13, 44 / 256, (189 - 128) / 256, (138 - 128) / 256],
	[0.25, 29 / 256, (186 - 128) / 256, (119 - 128) / 256],
	[0.38, 119 / 256, (194 - 128) / 256, (53 - 128) / 256],
	[0.60, 111 / 256, (73 - 128) / 256,  (59 - 128) / 256],
	[0.73, 205 / 256, (19 - 128) / 256,  (149 - 128) / 256],
	[0.86, 135 / 256, (83 - 128) / 256,  (200 - 128) / 256],
	[1,    73 / 256,  (95 - 128) / 256,  (225 - 128) / 256],
    ];
    const DMIN = Math.exp(-120 * Math.LN10 / 20), DMAX = 1;  // drange 120, limit 0

    const log = (msg) => { if (typeof dlog === "function") { dlog("wave: " + msg); } };

    let media = null, canvas = null, ctx2d = null;
    let specImage = null, volGrad = null;
    let binPos = null, binI0 = null, binI1 = null, binDelta = null;
    let colorLUT = null;  // colorLUT[(L値 << 8 | R値) * 3 + c] = RGB

    // ---- 共通: 描画先と表 ----

    function initCanvas(mediaElement, canvasElement) {
	media = mediaElement;
	canvas = canvasElement;
	canvas.width = W;
	canvas.height = H;
	ctx2d = canvas.getContext("2d");
	ctx2d.fillStyle = "black";
	ctx2d.fillRect(0, 0, W, H);
	ctx2d.fillStyle = PANEL_BG;
	ctx2d.fillRect(0, PANEL_Y, VOL_END, PANEL_H);
	volGrad = ctx2d.createLinearGradient(0, PANEL_Y + VOL_H, 0, PANEL_Y);
	volGrad.addColorStop(0, "rgb(0,255,0)");
	volGrad.addColorStop(1, "rgb(255,0,0)");
	specImage = ctx2d.createImageData(W, SPEC_H);
	if (! colorLUT) { colorLUT = buildColorLUT(); }
	drawWave(null, 0);
    }

    // rainbow 表の補間 (pick_color)。dst に y, u, v を足す
    function addColor(a, dst) {
	let i = 1;
	for (; i < RAINBOW.length - 1; i++) {
	    if (RAINBOW[i][0] >= a) { break; }
	}
	const p = RAINBOW[i - 1], q = RAINBOW[i];
	const f = (q[0] > p[0]) ? Math.min(1, Math.max(0, (a - p[0]) / (q[0] - p[0]))) : 0;
	const yf = 256 / 2;  // combined: 256 / チャンネル数
	dst[0] += (p[1] * (1 - f) + q[1] * f) * yf;
	dst[1] += (p[2] * (1 - f) + q[2] * f) * yf;
	dst[2] += (p[3] * (1 - f) + q[3] * f) * yf;
    }

    // L / R の値 (0〜255) の組 → RGB
    function buildColorLUT() {
	const lut = new Uint8ClampedArray(256 * 256 * 3);
	const yuv = new Float32Array(3);
	for (let l = 0; l < 256; l++) {
	    for (let r = 0; r < 256; r++) {
		yuv[0] = 0; yuv[1] = 127.5; yuv[2] = 127.5;
		addColor(l / 256, yuv);
		addColor(r / 256, yuv);
		const Y = Math.min(255, Math.max(0, yuv[0]));
		const U = Math.min(255, Math.max(0, yuv[1])) - 128;
		const V = Math.min(255, Math.max(0, yuv[2])) - 128;
		const o = (l * 256 + r) * 3;
		lut[o] = Y + 1.402 * V;
		lut[o + 1] = Y - 0.344136 * U - 0.714136 * V;
		lut[o + 2] = Y + 1.772 * U;
	    }
	}
	return lut;
    }

    // fscale=log の行 → ビン位置 (bin_pos / inv_log_scale)
    function buildBinPos(sampleRate) {
	const range = sampleRate / 2;
	binI0 = new Uint8Array(SPEC_H);
	binI1 = new Uint8Array(SPEC_H);
	binDelta = new Float32Array(SPEC_H);
	for (let yy = 0; yy < SPEC_H; yy++) {
	    const pos = (20 * Math.pow(2, yy * (Math.log2(range) - Math.log2(20)) / SPEC_H) + 20) * SPEC_H / range;
	    binI0[yy] = Math.min(SPEC_H - 1, Math.max(0, Math.trunc(pos)));
	    binI1[yy] = Math.min(SPEC_H - 1, Math.max(0, Math.trunc(pos + 1)));
	    binDelta[yy] = pos - Math.floor(pos);
	}
    }

    // specImage の列 x に 1 列描く。値はビン b が l[lo + b * stride] / r[ro + b * stride]。
    // l が null なら黒。
    function putColumn(x, l, lo, r, ro, stride) {
	const d = specImage.data;
	for (let yy = 0; yy < SPEC_H; yy++) {
	    const p = ((SPEC_H - 1 - yy) * W + x) * 4;  // 下が低音
	    if (! l) {
		d[p] = d[p + 1] = d[p + 2] = 0;
		d[p + 3] = 255;
		continue;
	    }
	    const i0 = binI0[yy], i1 = binI1[yy], f = binDelta[yy];
	    const lv = Math.round(f * l[lo + i1 * stride] + (1 - f) * l[lo + i0 * stride]);
	    const rv = Math.round(f * r[ro + i1 * stride] + (1 - f) * r[ro + i0 * stride]);
	    const c = (lv * 256 + rv) * 3;
	    d[p] = colorLUT[c];
	    d[p + 1] = colorLUT[c + 1];
	    d[p + 2] = colorLUT[c + 2];
	    d[p + 3] = 255;
	}
    }

    // 波形: heights[off + x] (-50〜50) を中心から描く。heights が null なら平らな線
    function drawWave(heights, off) {
	ctx2d.fillStyle = PANEL_BG;
	ctx2d.fillRect(0, PANEL_Y, VOL_X, PANEL_H);
	ctx2d.fillStyle = "yellow";
	for (let x = 0; x < WAVE_W; x++) {
	    const h = heights ? heights[off + x] : 0;
	    ctx2d.fillRect(x, (h >= 0) ? WAVE_CY - h : WAVE_CY, 1, Math.abs(h) + 1);
	}
    }

    const toHeight = (s) => {
	const h = Math.min(WAVE_A, Math.round(Math.sqrt(Math.abs(s)) * WAVE_A));
	return (s >= 0) ? h : -h;
    };

    // 音量のバー 1 本 (ch: 0=L, 1=R) の下から from〜to 行を、薄れ具合 a (1 = そのまま) で描く
    function drawBar(ch, from, to, a) {
	if (to <= from) { return; }
	ctx2d.globalAlpha = a;
	ctx2d.fillStyle = volGrad;
	ctx2d.fillRect(VOL_X + ch * (VOL_W + VOL_GAP), PANEL_Y + VOL_H - to, VOL_W, to - from);
	ctx2d.globalAlpha = 1;
    }

    // ---- リアルタイム解析 ----

    let actx = null, analysers = null, tdL = null, tdR = null;
    let cosT = null, sinT = null, win = null, winScale = 1;
    let specBuf = null;
    let lastNow = null, colAcc = 0;
    const liveHeights = new Int8Array(WAVE_W);

    function setup(mediaElement, canvasElement) {
	initCanvas(mediaElement, canvasElement);
	audioTap.attach(media);
	audioTap.use(connect, err => console.error("liveWave: 開始できません", err));
    }

    function connect(ctx, src) {
	actx = ctx;
	// モノラルなら L=R に広げてから L/R に分ける
	const stereo = actx.createGain();
	stereo.channelCount = 2;
	stereo.channelCountMode = "explicit";
	stereo.channelInterpretation = "speakers";
	const splitter = actx.createChannelSplitter(2);
	src.connect(stereo);
	stereo.connect(splitter);
	analysers = [0, 1].map(ch => {
	    const a = actx.createAnalyser();
	    a.fftSize = TD_SIZE;
	    splitter.connect(a, ch);
	    return a;
	});
	tdL = new Float32Array(TD_SIZE);
	tdR = new Float32Array(TD_SIZE);
	buildDFT();
	buildBinPos(actx.sampleRate);
	specBuf = [new Uint8Array(SPEC_H), new Uint8Array(SPEC_H)];
	log("live sr=" + actx.sampleRate);
	requestAnimationFrame(loop);
    }

    function buildDFT() {
	// ハン窓 (window_func.h の WFUNC_HANNING)
	win = new Float32Array(WIN);
	let sum = 0;
	for (let n = 0; n < WIN; n++) {
	    win[n] = 0.5 * (1 - Math.cos(2 * Math.PI * n / (WIN - 1)));
	    sum += win[n] * win[n];
	}
	winScale = 1 / Math.sqrt(sum);
	// 160 点は 2 の冪でないので DFT (ビン 0〜79 だけ使う)
	cosT = new Float32Array(SPEC_H * WIN);
	sinT = new Float32Array(SPEC_H * WIN);
	for (let k = 0; k < SPEC_H; k++) {
	    for (let n = 0; n < WIN; n++) {
		const th = 2 * Math.PI * k * n / WIN;
		cosT[k * WIN + n] = Math.cos(th);
		sinT[k * WIN + n] = Math.sin(th);
	    }
	}
    }

    // 1 チャンネル分の値 (0〜255) をビンごとに out へ
    const fr = new Float32Array(WIN);
    function spectrum(td, end, out) {
	for (let n = 0; n < WIN; n++) { fr[n] = td[end - WIN + n] * win[n]; }
	for (let k = 0; k < SPEC_H; k++) {
	    let re = 0, im = 0;
	    const o = k * WIN;
	    for (let n = 0; n < WIN; n++) {
		re += fr[n] * cosT[o + n];
		im -= fr[n] * sinT[o + n];
	    }
	    let a = Math.hypot(re, im) * winScale;
	    a = Math.min(DMAX, Math.max(DMIN, a));
	    a = Math.sqrt((a - DMIN) / (DMAX - DMIN));
	    out[k] = Math.min(255, Math.round(a * 256));  // showspectrum の Y と同じ
	}
    }

    function drawLiveSpectrum(n) {
	// n 列ぶん左へ流し、右端に新しい列を描く
	ctx2d.drawImage(canvas, n, 0, W - n, SPEC_H, 0, 0, W - n, SPEC_H);
	for (let c = 0; c < n; c++) {
	    const end = TD_SIZE - (n - 1 - c) * WIN;  // 古い列から
	    spectrum(tdL, end, specBuf[0]);
	    spectrum(tdR, end, specBuf[1]);
	    putColumn(W - n + c, specBuf[0], 0, specBuf[1], 0, 1);
	}
	ctx2d.putImageData(specImage, 0, 0, W - n, 0, n, SPEC_H);
    }

    function drawLiveVolume(dt, sampleCount) {
	// 前の絵を薄める
	ctx2d.globalAlpha = 1 - Math.exp(-VOL_FADE * dt);
	ctx2d.fillStyle = PANEL_BG;
	ctx2d.fillRect(VOL_X, PANEL_Y, VOL_END - VOL_X, PANEL_H);
	ctx2d.globalAlpha = 1;
	[tdL, tdR].forEach((td, ch) => {
	    let peak = 0;
	    for (let i = TD_SIZE - sampleCount; i < TD_SIZE; i++) {
		const v = Math.abs(td[i]);
		if (v > peak) { peak = v; }
	    }
	    drawBar(ch, 0, Math.round(Math.min(1, peak) * VOL_H), 1);
	});
    }

    function loop(now) {
	requestAnimationFrame(loop);
	if (media.paused) {  // 停止中は止めた絵のまま (動画と同じ)
	    lastNow = null;
	    return;
	}
	const dt = (lastNow === null) ? 0 : Math.min(1, (now - lastNow) / 1000);
	lastNow = now;
	analysers[0].getFloatTimeDomainData(tdL);
	analysers[1].getFloatTimeDomainData(tdR);
	colAcc += dt * actx.sampleRate / WIN;
	const n = Math.min(MAX_COLS, Math.floor(colAcc));
	colAcc -= Math.floor(colAcc);
	if (n > 0) { drawLiveSpectrum(n); }
	for (let x = 0; x < WAVE_W; x++) {
	    const i = TD_SIZE - WAVE_W + x;
	    liveHeights[x] = toHeight((tdL[i] + tdR[i]) / 2);
	}
	drawWave(liveHeights, 0);
	// showvolume は 1/25 秒ごとのピーク
	drawLiveVolume(dt, Math.min(TD_SIZE, Math.round(actx.sampleRate / 25)));
    }

    // ---- 事前計算データ (movie/wavedata.sh が作る WebP) で表示する ----
    //
    // 1 行 = 1/25 秒 (rate)。スペクトルの画像 (-wavedata.webp) は 1 行に L / R の
    // 12 列 × 80 ビン (x = ビン × 12 + 列)、波形と音量の画像 (-wavedata-wave.webp) は
    // 1 行に波形の高さ + 128 (200 個) と L / R のピーク × 255。
    // 開始時刻・行数などは 1 枚目の WebP の XMP 領域に JSON で入っている。
    // 再生位置から毎回全体を描き直すので、シークや停止にもそのまま合う。
    let data = null;               // XMP の中身 + url
    let dataFirst = null;          // 1 枚目のスペクトルの WebP (メタデータを読む時に取ったもの)
    const chunkCache = new Map();  // 画像番号 → { spec, wave } | "loading" | "error"
    const PREFETCH_SEC = 20;       // 画像の終わりがこの秒数より近づいたら次を読む
    const COLS = 12;               // 1 行のスペクトルの列数
    const VOL_HISTORY = 50;        // 音量の薄れを描く行数 (2 秒)
    let colsPerSec = 300;
    let lastDrawT = null, dataDirty = true;
    let clockBase = 0, clockNow = 0, lastCt = -1;
    const dataHeights = new Int8Array(WAVE_W);

    // WebP (RIFF) の "XMP " チャンクの JSON を読む
    function readXMP(buf) {
	const dv = new DataView(buf);
	const tag = (o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
	if (buf.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WEBP") {
	    throw new Error("WebP ではありません");
	}
	for (let o = 12; o + 8 <= buf.byteLength; ) {
	    const t = tag(o), n = dv.getUint32(o + 4, true);
	    if (t === "XMP ") {
		return JSON.parse(new TextDecoder().decode(new Uint8Array(buf, o + 8, n)));
	    }
	    o += 8 + n + (n & 1);
	}
	throw new Error("XMP (メタデータ) がありません");
    }

    // データ (1 枚目の WebP) を読んでメタデータを返す。無ければ reject。
    // play.js が設定を読んだ直後に呼ぶ (表示方法を決めるため)。
    function loadData(url) {
	const u = new URL(url, window.location.href).href;
	return fetch(u).then(res => {
	    if (! res.ok) { throw new Error("HTTP " + res.status); }
	    return res.arrayBuffer();
	}).then(buf => {
	    const meta = readXMP(buf);
	    if (meta.format !== "wavedata-1" || meta.specWidth !== SPEC_H * COLS * 2 ||
		meta.waveWidth !== WAVE_W + 2) {
		throw new Error("形式が違います: " + meta.format);
	    }
	    data = meta;
	    data.url = u;
	    dataFirst = new Blob([buf], { type: "image/webp" });
	    log("data " + url + " start=" + data.start + " rows=" + data.rows + " files=" + data.files);
	    return meta;
	});
    }

    function chunkUrl(i, kind) {
	const base = (kind === "wave") ? data.url.replace(/\.webp$/, "-wave.webp") : data.url;
	return (i === 0) ? base : base.replace(/\.webp$/, "-" + (i + 1) + ".webp");
    }

    // 画像をグレーの値の配列にする。メモリを抑えるため 1500 行ずつ切り出す。
    function decodeGray(blob) {
	const objUrl = URL.createObjectURL(blob);
	const img = new Image();
	img.src = objUrl;
	return img.decode().then(() => {
	    URL.revokeObjectURL(objUrl);
	    const w = img.width, h = img.height, slice = 1500;
	    const c = document.createElement("canvas");
	    c.width = w;
	    c.height = Math.min(slice, h);
	    const g = c.getContext("2d", { willReadFrequently: true });
	    const v = new Uint8Array(w * h);
	    for (let y0 = 0; y0 < h; y0 += slice) {
		const sh = Math.min(slice, h - y0);
		g.clearRect(0, 0, w, sh);
		g.drawImage(img, 0, y0, w, sh, 0, 0, w, sh);
		const px = g.getImageData(0, 0, w, sh).data;
		for (let i = 0, o = y0 * w; i < w * sh; i++) { v[o + i] = px[i * 4]; }
	    }
	    return v;
	});
    }

    function fetchBlob(url) {
	return fetch(url).then(res => {
	    if (! res.ok) { throw new Error("HTTP " + res.status); }
	    return res.blob();
	});
    }

    function loadChunk(i) {
	if (i < 0 || i >= data.files || chunkCache.has(i)) { return; }
	chunkCache.set(i, "loading");
	const specBlob = (i === 0 && dataFirst) ? Promise.resolve(dataFirst) : fetchBlob(chunkUrl(i, "spec"));
	Promise.all([specBlob.then(decodeGray), fetchBlob(chunkUrl(i, "wave")).then(decodeGray)]).then(([spec, wave]) => {
	    chunkCache.set(i, { spec, wave });
	    if (i === 0) { dataFirst = null; }
	    dataDirty = true;
	    log("chunk " + i + " loaded");
	}).catch(err => {
	    chunkCache.set(i, "error");
	    console.error("liveWave: chunk load failed", i, err);
	    log("chunk " + i + " failed");
	});
    }

    // 今の画像と前後だけ残す
    function evictChunks(cur) {
	for (const k of [...chunkCache.keys()]) {
	    if (chunkCache.get(k) !== "loading" && (k < cur - 1 || k > cur + 1)) {
		chunkCache.delete(k);
	    }
	}
    }

    // 行番号 → [画像, 画像の中の行]。まだ無ければ読み込みを始めて null
    function rowRef(row) {
	if (row < 0 || row >= data.rows) { return null; }
	const ci = Math.floor(row / data.chunkRows);
	const c = chunkCache.get(ci);
	if (! c || typeof c === "string") { loadChunk(ci); return null; }
	return [c, row - ci * data.chunkRows];
    }

    // 再生位置。currentTime の更新が粗いブラウザ (YouTube を含む) でも滑らかに
    // 流れるよう、値が変わらない間は前回からの経過時間で進める (0.5 秒まで)。
    function mediaTime(now) {
	let ct;
	try { ct = media.getCurrentTime(); } catch (e) { ct = 0; }
	if (! Number.isFinite(ct)) { ct = 0; }
	let paused = true;
	try { paused = media.isPaused(); } catch (e) { }
	if (ct !== lastCt || paused) {
	    lastCt = ct;
	    clockBase = ct;
	    clockNow = now;
	    return ct;
	}
	return clockBase + Math.min(0.5, (now - clockNow) / 1000);
    }

    // 時刻 t までの 320 列 (右端が t を含む列)。データが無い列は黒
    function drawDataSpectrum(t) {
	const sw = data.specWidth, half = SPEC_H * COLS;
	const last = Math.floor((t - data.start) * colsPerSec);
	let ok = true;
	for (let x = 0; x < W; x++) {
	    const col = last - (W - 1) + x;
	    const row = Math.floor(col / COLS);
	    const ref = (col >= 0) ? rowRef(row) : null;
	    if (! ref) {
		putColumn(x, null);
		if (col >= 0 && row < data.rows) { ok = false; }
		continue;
	    }
	    const [c, r] = ref;
	    const o = r * sw + (col - row * COLS);
	    putColumn(x, c.spec, o, c.spec, o + half, COLS);
	}
	ctx2d.putImageData(specImage, 0, 0);
	return ok;
    }

    // 波形と音量 (行 row)。音量は前の行から順に、新しい行ほど上書きして薄れを描く
    function drawDataPanel(row) {
	const ww = data.waveWidth;
	const ref = rowRef(row);
	if (ref) {
	    const [c, r] = ref;
	    const o = r * ww;
	    for (let x = 0; x < WAVE_W; x++) { dataHeights[x] = c.wave[o + x] - 128; }
	    drawWave(dataHeights, 0);
	} else {
	    drawWave(null, 0);
	}
	ctx2d.fillStyle = PANEL_BG;
	ctx2d.fillRect(VOL_X, PANEL_Y, VOL_END - VOL_X, PANEL_H);
	for (let ch = 0; ch < 2; ch++) {
	    let covered = 0;  // 新しい行で描いた高さ
	    for (let k = 0; k < VOL_HISTORY && covered < VOL_H; k++) {
		const rr = rowRef(row - k);
		if (! rr) { continue; }
		const [c, r] = rr;
		const h = Math.round(c.wave[r * ww + WAVE_W + ch] * VOL_H / 255);
		if (h > covered) {
		    drawBar(ch, covered, h, Math.exp(-VOL_FADE * k / data.rate));
		    covered = h;
		}
	    }
	}
	return !! ref || row < 0 || row >= data.rows;
    }

    function dataLoop(now) {
	requestAnimationFrame(dataLoop);
	const t = mediaTime(now);
	if (t === lastDrawT && ! dataDirty) { return; }  // 停止中は描き直さない
	dataDirty = false;
	lastDrawT = t;
	// 読み込み: 今の画像と、終わりが近ければ次の画像
	const row = Math.floor((t - data.start) * data.rate);
	const cur = Math.min(data.files - 1, Math.max(0, Math.floor(row / data.chunkRows)));
	loadChunk(cur);
	if ((cur + 1) * data.chunkRows - row < PREFETCH_SEC * data.rate) { loadChunk(cur + 1); }
	evictChunks(cur);
	const ok = drawDataSpectrum(t) && drawDataPanel(row);
	if (! ok) { dataDirty = true; }  // 読み込めたら描き直す (停止中でも)
    }

    // loadData が済んだ後に呼ぶ
    function setupData(mediaElement, canvasElement) {
	initCanvas(mediaElement, canvasElement);
	buildBinPos(data.sampleRate);
	colsPerSec = data.sampleRate / WIN;
	loadChunk(0);
	requestAnimationFrame(dataLoop);
    }

    return { setup, loadData, setupData };
})();
