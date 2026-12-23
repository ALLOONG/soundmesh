import re, pathlib
src = pathlib.Path(__file__).parent
VEN = pathlib.Path(__file__).parent / 'vendor'
import datetime
BUILD = (datetime.datetime.utcnow() + datetime.timedelta(hours=8)).strftime('%m-%d %H:%M')
js = [f"const BUILD = '{BUILD}';"]
for f in ['fft.js', 'calib.js', 'clock.js', 'worklet.js', 'sound.js', 'player.js', 'capture.js', 'net.js', 'lyricfmt.js', 'stage.js', 'lyrics.js', 'app.js']:
    t = (src / f).read_text()
    t = re.sub(r'^import .*?;\s*$', '', t, flags=re.M)
    t = re.sub(r'^export ', '', t, flags=re.M)
    js.append(f'// ===== {f} =====\n' + t)
def vendor(path):
    t = pathlib.Path(path).read_text()
    t = re.sub(r'//# sourceMappingURL=.*$', '', t, flags=re.M)
    return t.replace('</script', '<\\/script')
page = (src / 'page.html').read_text()
page = page.replace('/*STYLE*/', (src / 'style.css').read_text())
page = page.replace('/*VENDOR*/', '// PeerJS (MIT) + qrcode-generator (MIT)\n' + vendor(VEN / 'peerjs.min.js') + '\n' + vendor(VEN / 'qrcode.js') + '\n// js-yaml (MIT)\n' + vendor(VEN / 'js-yaml.min.js'))
page = page.replace('/*TRYSTERO*/', '// Trystero (MIT)\n' + vendor(VEN / 'trystero.min.js'))
page = page.replace('/*SCRIPT*/', '\n'.join(js))
out = pathlib.Path(__file__).parent.parent / 'index.html'  # 输出到网站根目录
out.write_text(page)
print(len(page), 'bytes')
