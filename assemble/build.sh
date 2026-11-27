#!/bin/bash
set -euo pipefail
mkdir -p out && cd out
curl -fsS "$BASE/job/$JOB/script?k=$ASSET_KEY" -o script.json
N=$(jq length script.json)
: > list.txt
IDX=0
for j in $(seq 0 $((N-1))); do
  jq -r ".[$j].narration" script.json > n$j.txt
  python3 -m edge_tts --file n$j.txt --voice en-US-GuyNeural --rate=+8% --write-media a$j.mp3
  D=$(ffprobe -v error -show_entries format=duration -of csv=p=0 a$j.mp3)
  K=$(jq ".[$j].shots|length" script.json)
  PER=$(awk "BEGIN{printf \"%.3f\", ($D+0.3)/$K}")
  FR=$(awk "BEGIN{printf \"%d\", $PER*25+1}")
  : > l$j.txt
  for k in $(seq 0 $((K-1))); do
    curl -fsS "$BASE/job/$JOB/$IDX?k=$ASSET_KEY" -o i$IDX.jpg
    # alternate slow zoom in / zoom out
    if [ $((k%2)) -eq 0 ]; then Z="min(zoom+0.0012,1.2)"; else Z="if(eq(on,1),1.2,max(zoom-0.0012,1.0))"; fi
    ffmpeg -loglevel error -y -loop 1 -i i$IDX.jpg -vf "scale=3840:2160:flags=lanczos,zoompan=z='$Z':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=$FR:s=1920x1080:fps=25,format=yuv420p" -frames:v $FR -c:v libx264 -preset veryfast s$IDX.mp4
    echo "file s$IDX.mp4" >> l$j.txt
    IDX=$((IDX+1))
  done
  ffmpeg -loglevel error -y -f concat -safe 0 -i l$j.txt -c copy v$j.mp4
  python3 ../assemble/captions.py n$j.txt "$D" c$j.ass
  ffmpeg -loglevel error -y -i v$j.mp4 -i a$j.mp3 -vf "ass=c$j.ass:fontsdir=/usr/share/fonts/truetype/dejavu" -map 0:v -map 1:a -c:v libx264 -preset veryfast -c:a aac -shortest seg$j.mp4
  echo "file seg$j.mp4" >> list.txt
done
ffmpeg -loglevel error -y -f concat -safe 0 -i list.txt -c copy final.mp4
curl -sS -F chat_id="$CHAT" -F video=@final.mp4 -F supports_streaming=true "https://api.telegram.org/bot$TELEGRAM_TOKEN/sendVideo" > send.json || true
