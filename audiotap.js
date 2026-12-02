"use strict";

/*
 * 再生中の動画の音声を Web Audio に取り出す口 (cqt.js と wave.js が共有する)。
 *
 * createMediaElementSource は 1 つの video 要素につき 1 回しか呼べないので、
 * 取り出しはここで 1 回だけ行い、使う側には use() で同じ source を渡す。
 *
 *   <video> → MediaElementSource ─→ (DelayNode) → destination
 *                                └→ 使う側 (use) がつなぐ解析ノード
 *
 * AudioContext は操作 (タップ等) の中でないと鳴らせない (iOS) ので、最初の操作で
 * 作る。それまでは video 要素がそのまま音を出す。
 * 動いていない AudioContext に video の音声をつなぐと無音になるため、
 * 操作の外では AudioContext が本当に動いた時だけつなぐ。
 */

const audioTap = (() => {
    const log = (msg) => { if (typeof dlog === "function") { dlog("audiotap: " + msg); } };

    let media = null, actx = null, src = null;
    let connected = false;
    let outDelay = 0;
    const users = [];  // [onConnect, onError]

    // 取り出す video を決める (2 回目以降は同じ要素のみ)。操作と再生開始を待つ
    function attach(mediaElement) {
	if (media) {
	    if (media !== mediaElement) { console.error("audioTap: 別の要素は取り出せません"); }
	    return;
	}
	media = mediaElement;
	// PC ブラウザは、同じオリジンの親ページで操作済みなら、操作なしの iframe
	// (一覧ページの連続再生の次の曲) でも音付きの自動再生を許す。その場合は
	// AudioContext も動かせるので、再生が始まった時にも開始を試みる。
	// 許されなければ (iOS など) 何もせず、タップを待つ。
	media.addEventListener("playing", () => tryAutoStart());
	for (const t of ["pointerdown", "touchend", "click", "keydown"]) {
	    document.addEventListener(t, () => start(), true);
	}
    }

    // 取り出せたら onConnect(actx, source) を呼ぶ (取り出し済みならすぐ呼ぶ)
    function use(onConnect, onError) {
	users.push([onConnect, onError]);
	if (src) { call(onConnect, onError); }
    }

    // 音声だけを遅らせる (cqtdelay)。つなぐ前に呼ぶ
    function setOutputDelay(sec) {
	outDelay = Math.max(outDelay, sec);
    }

    function call(onConnect, onError) {
	try {
	    onConnect(actx, src);
	} catch (err) {
	    console.error("audioTap user failed", err);
	    if (onError) { onError(err); }
	}
    }

    function fail(err) {
	console.error("audioTap failed", err);
	log("failed " + err.message);
	for (const [, onError] of users) {
	    if (onError) { onError(err); }
	}
    }

    // AudioContext を作る (まだ動いていなくてもよい)
    function ensureContext() {
	if (actx) { return true; }
	try {
	    // iOS 17+: Web Audio の音がマナースイッチで消えないようにする
	    if (navigator.audioSession) { navigator.audioSession.type = "playback"; }
	    actx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" });
	    log("context state=" + actx.state);
	    return true;
	} catch (err) {
	    fail(err);
	    return false;
	}
    }

    // 操作 (タップ等) の中: 開始が許されるので、すぐつなぐ
    function start() {
	if (! media || ! ensureContext()) { return; }
	if (actx.state === "suspended") { actx.resume(); }
	if (! connected) { connect(); }
    }

    // 操作の外 (再生開始時): 開始を試み、本当に動いた時だけつなぐ
    function tryAutoStart() {
	if (connected || ! ensureContext()) { return; }
	if (actx.state === "running") { connect(); return; }
	actx.resume().then(() => {
	    if (actx.state === "running" && ! connected) {
		log("auto start (no tap)");
		connect();
	    }
	}).catch(() => { });
    }

    function connect() {
	connected = true;
	try {
	    const s = actx.createMediaElementSource(media);
	    // 先に音の出口をつなぐ (以降で失敗しても無音にならないように)
	    let out = s;
	    if (outDelay > 0) {
		const d = actx.createDelay(Math.max(1, outDelay));
		d.delayTime.value = outDelay;
		s.connect(d);
		out = d;
	    }
	    out.connect(actx.destination);
	    src = s;
	    log("connect sr=" + actx.sampleRate + " state=" + actx.state);
	} catch (err) {
	    fail(err);
	    return;
	}
	for (const [onConnect, onError] of users) { call(onConnect, onError); }
    }

    return { attach, use, start, setOutputDelay };
})();
