#! /bin/bash
# 曲設定 (JSON) の再生範囲の、波形・音量ゲージ・スペクトル表示データ (WebP) を作る。
# require) ffmpeg, ffprobe, cwebp, webpmux, python3 (movie/dataconf.py)
#
# usage: bash movie/wavedata.sh <曲設定.json> [音声ファイル]
#   例) bash movie/wavedata.sh movie/beethoven/symphony9-1-bohm-VPO.json
#
# 出力: movie/<設定と同じディレクトリ>/<設定の名前>-wavedata.webp (スペクトル)
#       movie/<設定と同じディレクトリ>/<設定の名前>-wavedata-wave.webp (波形と音量)
#   play.js は bigvideo の曲でこの名前を探し、あれば file の動画 (音声無しの
#   波形+音量ゲージ) の代わりに使う (wave.js が描く)。設定 JSON の書き換えは不要。
#   bigvideo が YouTube で音声を取り出せない曲のためのもの。
#
# 中身: 毎秒 25 行のグレースケール画像。音声は 48kHz に揃えてから計算する。
#   1 行 = 1/25 秒 (1920 サンプル)。
#   スペクトル (-wavedata.webp, 非可逆): 幅 1920
#     L 960 + R 960: showspectrum (s=12x80, ハン窓 160 サンプル, scale=sqrt, fscale=lin)
#     の値 × 256。x = ビン × 12 + 列 (列 = 160 サンプル)
#   波形と音量 (-wavedata-wave.webp, 可逆。行ごとに別の区間なので非可逆では崩れる): 幅 202
#     波形 200: 行の終わりの 200 サンプルの L/R 平均を sqrt(|値|) × 50 にした高さ + 128
#     音量 2: 行の中の L / R のピーク × 255
#   スペクトルの値は wave.js がその場で描く時と同じ計算 (ffmpeg の
#   showspectrum=s=320x80:scale=sqrt と同じ窓・値) で、色付けと周波数軸は wave.js が行う。
#   設定の再生範囲 (timeScope、無ければ全体) の前後 1 秒を含めて作る。
#   開始時刻などは WebP の XMP 領域に JSON で入れてある (wave.js が読む)。
#   1 枚は 7500 行 (5 分) までにして (幅が広いので読み込み後のメモリを抑えるため)、長いと
#   foo-wavedata-2.webp / foo-wavedata-wave-2.webp … に分ける。
#
# 音声の探し方は cqtdata.sh と同じ (dataconf.py)。

set -euo pipefail

if [ $# -lt 1 ] || [ $# -gt 2 ]; then
    echo "Usage: bash movie/wavedata.sh <config.json> [audio-file]"
    exit 1
fi

root=$(cd "$(dirname "$0")/.." && pwd)   # リポジトリの最上位 (play.html の場所)
config=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
audio=${2:-}

rate=25          # 1 秒あたりの行数
sr=48000         # 計算するサンプリング周波数 (1 行 = 1920 サンプル = 12 列 × 160)
maxrows=7500     # 1 枚の行数の上限 (5 分。読み込み後のメモリを 1 枚 15MB 程度に抑える)
quality=80       # WebP の品質
margin=1         # 再生範囲の前後に足す秒数
showspectrum="showspectrum=s=12x80:slide=fullframe:mode=combined:color=channel:scale=sqrt:fscale=lin"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# 設定を読んで、出力先・音声ファイル・範囲を決める (dataconf.py)
vars=$(python3 "$root/movie/dataconf.py" "$root" "$config" "$audio" "$margin" -wavedata)
eval "$vars"

rows=$(awk -v d="$length" -v r=$rate 'BEGIN { printf "%d", d * r + 0.999 }')
files=$(( (rows + maxrows - 1) / maxrows ))
chunk=$(( (rows + files - 1) / files ))   # 1 枚の行数 (枚数で均等に割る)

# 範囲の音声 (ステレオ 48kHz の float)。スペクトルもこれから計算して時刻を揃える
ffmpeg -nostdin -v error -y -ss "$start" -t "$length" -i "$src" -map 0:a:0 \
       -ac 2 -ar $sr -f f32le "$tmp/pcm.raw"
for ch in 0 1; do
    # 1 フレーム = 12 列 × 80 ビン。下の行が低いビン (fscale=lin なので行 = ビン)
    ffmpeg -nostdin -v error -y -f f32le -ar $sr -ac 2 -i "$tmp/pcm.raw" -filter_complex \
	   "[0:a]pan=mono|c0=c$ch,$showspectrum,extractplanes=y[o]" \
	   -map "[o]" -f rawvideo -pix_fmt gray "$tmp/spec$ch.raw"
done

cat > "$tmp/pack.py" <<'EOF'
import array, math, sys
tmp, rows, chunk = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
HOP, BINS, COLS, WAVE = 160, 80, 12, 200
SPF = HOP * COLS                      # 1 行のサンプル数 (1920)
FR = BINS * COLS                      # 1 チャンネル分のスペクトル (960)
SW, WW = FR * 2, WAVE + 2             # 画像の幅 (スペクトル 1920, 波形と音量 202)
pcm = array.array("f")
with open(tmp + "/pcm.raw", "rb") as f:
    pcm.frombytes(f.read())
spec = [open(tmp + "/spec%d.raw" % ch, "rb").read() for ch in (0, 1)]
for i in range((rows + chunk - 1) // chunk):
    sout = bytearray(SW * chunk)      # 最後の 1 枚の余りは 0
    wout = bytearray(WW * chunk)
    for y in range(chunk):
        r = i * chunk + y
        if r >= rows:
            break
        o = y * SW
        for ch in (0, 1):
            fr = spec[ch][r * FR:(r + 1) * FR]
            if len(fr) < FR:          # 末尾の端数 (showspectrum が出さない分) は 0
                continue
            base = o + ch * FR
            for b in range(BINS):
                src = (BINS - 1 - b) * COLS
                sout[base + b * COLS:base + (b + 1) * COLS] = fr[src:src + COLS]
        seg = pcm[2 * r * SPF:2 * (r + 1) * SPF]
        if not seg:
            continue
        o = y * WW
        n = len(seg) // 2
        for x in range(WAVE):
            j = n - WAVE + x
            s = (seg[2 * j] + seg[2 * j + 1]) / 2 if j >= 0 else 0.0
            h = min(50, round(math.sqrt(abs(s)) * 50))
            wout[o + x] = 128 + (h if s >= 0 else -h)
        for ch in (0, 1):
            c = seg[ch::2]
            wout[o + WAVE + ch] = round(min(1.0, max(max(c), -min(c))) * 255)
    for name, buf in (("spec", sout), ("wave", wout)):
        with open(tmp + "/%d.%s.gray" % (i + 1, name), "wb") as f:
            f.write(buf)
print(SW, WW)
EOF
read swidth wwidth < <(python3 "$tmp/pack.py" "$tmp" "$rows" "$chunk")

out_dir=$(dirname "$out")
mkdir -p "$out_dir"
rm -f "$out.webp" "$out"-[0-9]*.webp "$out"-wave.webp "$out"-wave-[0-9]*.webp
cat > "$tmp/meta.json" <<EOF
{"format":"wavedata-1","start":$start,"rate":$rate,"rows":$rows,"chunkRows":$chunk,"files":$files,"specWidth":$swidth,"waveWidth":$wwidth,"sampleRate":$sr,"source":"$(basename "$src")","showspectrum":"$showspectrum"}
EOF
for i in $(seq 1 $files); do
    if [ $i -eq 1 ]; then f="$out.webp"; w="$out-wave.webp"; else f="$out-$i.webp"; w="$out-wave-$i.webp"; fi
    ffmpeg -nostdin -v error -y -f rawvideo -pix_fmt gray -s ${swidth}x$chunk -i "$tmp/$i.spec.gray" "$tmp/$i.png"
    ffmpeg -nostdin -v error -y -f rawvideo -pix_fmt gray -s ${wwidth}x$chunk -i "$tmp/$i.wave.gray" "$tmp/$i.wave.png"
    cwebp -quiet -lossless -z 9 "$tmp/$i.wave.png" -o "$w"
    cwebp -quiet -q $quality -m 6 "$tmp/$i.png" -o "$tmp/$i.webp"
    if [ $i -eq 1 ]; then
        webpmux -set xmp "$tmp/meta.json" "$tmp/$i.webp" -o "$f" 2>&1 | grep -v "^Saved file" >&2 || true
        [ -s "$f" ] || { echo "wavedata: webpmux に失敗しました: $f"; exit 1; }
    else
        mv "$tmp/$i.webp" "$f"
    fi
done

echo "${out#$root/}.webp: $files file(s), $(cat "$out".webp "$out"-[0-9]*.webp "$out"-wave*.webp 2>/dev/null | wc -c | awk '{printf "%d", $1/1024}') KB," \
     "range ${start}s + ${length}s, source $(basename "$src")"
