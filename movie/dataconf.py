# 曲設定 (JSON) から、事前計算データの出力先・音声ファイル・範囲を決める。
# cqtdata.sh と wavedata.sh が使う。結果は sh の変数 (out, src, start, length) で出す。
#
# usage: python3 movie/dataconf.py <root> <config.json> <audio|""> <margin> <suffix>
#   出力先: movie/<設定と同じディレクトリ>/<設定の名前><suffix>
#   音声は設定の bigvideo / file から音声のあるものを探す
#   (noaudio / YouTube の時は、同じ名前の -noaudio を除いたもの・-big・spectrum の元の名前も見る)。
import json, os, re, shlex, subprocess, sys
prog = "dataconf"
root, config, audio, margin, suffix = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4]), sys.argv[5]

def string_to_time(s):  # utils.js の stringToTime と同じ解釈
    s = str(s).strip()
    num = r"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?"
    if re.fullmatch(num + r"(?::" + num + r")+s?", s):
        t = 0.0
        for x in re.sub(r"s$", "", s).split(":"):
            t = t * 60 + float(x)
        return t
    m = re.fullmatch(r"(?:(" + num + r")h)?(?:(" + num + r")m)?(?:(" + num + r")s?)?", s)
    if m and any(g is not None for g in m.groups()):
        h, mi, se = (float(g) if g is not None else 0.0 for g in m.groups())
        return h * 3600 + mi * 60 + se
    sys.exit(prog + ": 解釈できない時間表記: %r" % s)

def has_audio(path):
    if not os.path.isfile(path):
        return False
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries",
                        "stream=index", "-of", "csv=p=0", path], capture_output=True, text=True)
    return r.stdout.strip() != ""

def duration(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                        "-of", "csv=p=0", path], capture_output=True, text=True, check=True)
    return float(r.stdout.strip())

c = json.load(open(config))
rel = os.path.relpath(config, root)
if rel.startswith(".."):
    sys.exit(prog + ": 設定がリポジトリの外にあります: " + config)
rel = re.sub(r"^movie/", "", rel)
out = os.path.join(root, "movie", re.sub(r"\.json$", "", rel) + suffix)

# 音声ファイル
cands = []
if audio:
    cands.append(os.path.abspath(audio))
else:
    for key in ("bigvideo", "file"):
        v = c.get(key, "")
        if v and not v.startswith("http"):
            p = os.path.join(root, v)
            cands += [p, p.replace("-noaudio", ""), re.sub(r"(-noaudio)?\.mp4$", "-big.mp4", p)]
    sp = c.get("spectrum", "")
    if sp:
        b = os.path.join(root, re.sub(r"-spectrum\.mp4$", "", sp))
        cands += [b + ".mp4", b + ".m4a", b + "-big.mp4"]
src = next((p for p in cands if has_audio(p)), None)
if not src:
    sys.exit(prog + ": 音声のあるファイルが見つかりません。2 番目の引数で指定してください。候補: "
             + ", ".join(sorted(set(os.path.relpath(p, root) for p in cands))))

# 範囲 (動画の時間。timeScheduleOffset があれば play.js と同じく引く)
dur = duration(src)
offset = string_to_time(c["timeScheduleOffset"]) if "timeScheduleOffset" in c else 0.0
if "timeScope" in c:
    head = string_to_time(c["timeScope"]["headTime"]) - offset
    tail = string_to_time(c["timeScope"]["tailTime"]) - offset
else:
    head, tail = 0.0, dur
start = max(0.0, head - margin)
end = min(dur, tail + margin)
if end <= start:
    sys.exit(prog + ": 範囲が空です (%.1f〜%.1f, 音声の長さ %.1f)" % (start, end, dur))

for k, v in (("out", out), ("src", src), ("start", "%.3f" % start), ("length", "%.3f" % (end - start))):
    print("%s=%s" % (k, shlex.quote(v)))
