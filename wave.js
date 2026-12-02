"use strict";

/*
 * bigvideo の曲で file に指定している「音声無しの波形+音量ゲージ」動画と同じ絵を、
 * 再生中の音声から canvas (320x180) にその場で描く。動画は次の ffmpeg で作っている:
 *
 *   [0:a]showspectrum=mode=combined:color=rainbow:scale=sqrt:fscale=log:slide=scroll:s=320x80:fps=$r,pad=320:180[ss];
 *   [0:a]aformat=channel_layouts=mono,showwaves=s=400x100:mode=line:scale=sqrt:colors=yellow:n=0.25[sw];
 *   [0:a]showvolume=w=100:h=50:b=4:o=v:t=0:v=0,pad=210:100[vs];
 *   [sw][vs]overlay=w[bg];
 *   [ss][bg]overlay=0:H-h[out]
 *
 * 配置 (320x180):
 *   y   0〜 80: スペクトル (showspectrum)。右端が最新で左へ流れる。下が低音
 *   y  80〜180: x 0〜200 波形 (showwaves)、x 210〜314 音量 (showvolume, L / R)
 *
 * showspectrum (libavfilter/avf_showspectrum.c の既定値を含めてなぞる):
 *   - 窓: ハン窓 160 サンプル (高さ 80 × 2)、重なり無し → 毎秒 sampleRate/160 列 (48kHz で 300 列)
 *   - 値: |FFT| / sqrt(Σ窓²) を 1e-6〜1 に収め、sqrt
 *   - 周波数軸 (fscale=log): 行 yy のビン位置 = (20·2^(yy·log2(nyq/20)/80) + 20)·80/nyq
 *   - 色: rainbow 表を線形補間した YUV を L/R で足し (combined)、BT.601 (フルレンジ) で RGB に
 * showwaves: L/R 平均、1 サンプル 1px で 200 サンプル (ffmpeg の出力を測った値)。
 *   高さ = sqrt(|値|) × 50、中心から線を引く (mode=line)
 * showvolume: L/R のピーク (線形) × 100px。色は高さの割合 p で (p, 1-p, 0)。
 *   前の絵は毎秒 1/10 ほどに薄れる (ffmpeg の出力を測った値)
 *
 * 違い: 動画はその時刻の音を描くが、こちらは再生して出力に送った直後の音を描くので、
 * 出力の遅れ (数十ミリ秒) の分だけ早く見える。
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

    let media = null, canvas = null, ctx2d = null;
    let actx = null, analysers = null, tdL = null, tdR = null;
    let cosT = null, sinT = null, win = null, winScale = 1, binPos = null;
    let colImage = null, specBuf = null, volGrad = null;
    let lastNow = null, colAcc = 0;

    function setup(mediaElement, canvasElement) {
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
	drawWave(null);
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
	buildTables(actx.sampleRate);
	requestAnimationFrame(loop);
    }

    function buildTables(sampleRate) {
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
	// fscale=log の行 → ビン位置 (bin_pos / inv_log_scale)
	const range = sampleRate / 2;
	binPos = new Float32Array(SPEC_H);
	for (let yy = 0; yy < SPEC_H; yy++) {
	    binPos[yy] = (20 * Math.pow(2, yy * (Math.log2(range) - Math.log2(20)) / SPEC_H) + 20) * SPEC_H / range;
	}
	colImage = ctx2d.createImageData(MAX_COLS, SPEC_H);
	specBuf = [new Float32Array(SPEC_H), new Float32Array(SPEC_H)];
    }

    // 1 チャンネル分の値 (0〜1) をビンごとに out へ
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
	    out[k] = Math.min(1, Math.max(0, Math.sqrt((a - DMIN) / (DMAX - DMIN))));
	}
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

    // 列 x (colImage 内) に描く
    const yuv = new Float32Array(3);
    function putColumn(x) {
	const d = colImage.data;
	for (let yy = 0; yy < SPEC_H; yy++) {
	    const pos = binPos[yy];
	    const i0 = Math.min(SPEC_H - 1, Math.max(0, Math.trunc(pos)));
	    const i1 = Math.min(SPEC_H - 1, Math.max(0, Math.trunc(pos + 1)));
	    const delta = pos - Math.floor(pos);
	    yuv[0] = 0; yuv[1] = 127.5; yuv[2] = 127.5;
	    for (const v of specBuf) {
		addColor(delta * v[i1] + (1 - delta) * v[i0], yuv);
	    }
	    const Y = Math.min(255, Math.max(0, yuv[0]));
	    const U = Math.min(255, Math.max(0, yuv[1])) - 128;
	    const V = Math.min(255, Math.max(0, yuv[2])) - 128;
	    const p = ((SPEC_H - 1 - yy) * MAX_COLS + x) * 4;  // 下が低音
	    d[p] = Y + 1.402 * V;
	    d[p + 1] = Y - 0.344136 * U - 0.714136 * V;
	    d[p + 2] = Y + 1.772 * U;
	    d[p + 3] = 255;
	}
    }

    function drawSpectrum(n) {
	// n 列ぶん左へ流し、右端に新しい列を描く
	ctx2d.drawImage(canvas, n, 0, W - n, SPEC_H, 0, 0, W - n, SPEC_H);
	for (let c = 0; c < n; c++) {
	    const end = TD_SIZE - (n - 1 - c) * WIN;  // 古い列から
	    spectrum(tdL, end, specBuf[0]);
	    spectrum(tdR, end, specBuf[1]);
	    putColumn(c);
	}
	ctx2d.putImageData(colImage, W - n, 0, 0, 0, n, SPEC_H);
    }

    function drawWave(td) {
	ctx2d.fillStyle = PANEL_BG;
	ctx2d.fillRect(0, PANEL_Y, VOL_X, PANEL_H);
	ctx2d.fillStyle = "yellow";
	for (let x = 0; x < WAVE_W; x++) {
	    const i = TD_SIZE - WAVE_W + x;
	    const s = td ? (tdL[i] + tdR[i]) / 2 : 0;
	    const h = Math.min(WAVE_A, Math.round(Math.sqrt(Math.abs(s)) * WAVE_A));
	    ctx2d.fillRect(x, (s >= 0) ? WAVE_CY - h : WAVE_CY, 1, h + 1);
	}
    }

    function drawVolume(dt, sampleCount) {
	// 前の絵を薄める
	ctx2d.globalAlpha = 1 - Math.exp(-VOL_FADE * dt);
	ctx2d.fillStyle = PANEL_BG;
	ctx2d.fillRect(VOL_X, PANEL_Y, VOL_END - VOL_X, PANEL_H);
	ctx2d.globalAlpha = 1;
	ctx2d.fillStyle = volGrad;
	[tdL, tdR].forEach((td, ch) => {
	    let peak = 0;
	    for (let i = TD_SIZE - sampleCount; i < TD_SIZE; i++) {
		const v = Math.abs(td[i]);
		if (v > peak) { peak = v; }
	    }
	    const h = Math.round(Math.min(1, peak) * VOL_H);
	    if (h > 0) {
		ctx2d.fillRect(VOL_X + ch * (VOL_W + VOL_GAP), PANEL_Y + VOL_H - h, VOL_W, h);
	    }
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
	if (n > 0) { drawSpectrum(n); }
	drawWave(tdL);
	// showvolume は 1/25 秒ごとのピーク
	drawVolume(dt, Math.min(TD_SIZE, Math.round(actx.sampleRate / 25)));
    }

    return { setup };
})();
