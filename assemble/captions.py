import sys, json
# usage: captions.py narration.txt duration out.ass
words = open(sys.argv[1]).read().split()
dur = float(sys.argv[2])
chunks = [words[i:i+3] for i in range(0, len(words), 3)] or [[""]]
per = dur / len(chunks)
def t(x):
    h=int(x//3600); m=int(x%3600//60); s=x%60
    return f"{h}:{m:02d}:{s:05.2f}"
out = ["[Script Info]","ScriptType: v4.00+","PlayResX: 1920","PlayResY: 1080","",
"[V4+ Styles]","Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding",
"Style: Default,DejaVu Sans,84,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,1,0,0,0,100,100,0,0,1,6,2,2,60,60,70,1","",
"[Events]","Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text"]
for i, c in enumerate(chunks):
    hi = max(range(len(c)), key=lambda j: len(c[j]))
    txt = " ".join(("{\\c&H00D7FF&}"+w.upper()+"{\\c&HFFFFFF&}") if j==hi else w.upper() for j,w in enumerate(c))
    out.append(f"Dialogue: 0,{t(i*per)},{t((i+1)*per)},Default,,0,0,0,,{txt}")
open(sys.argv[3],"w").write("\n".join(out))
