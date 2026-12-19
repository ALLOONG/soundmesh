import re, pathlib
src = pathlib.Path(__file__).parent / 'src'
LIVE = pathlib.Path(__file__).parent.parent / 'soundmesh-live'
js = []
for f in ['fft.js', 'calib.js', 'clock.js', 'worklet.js', 'player.js', 'capture.js', 'net.js', 'app.js']:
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
page = page.replace('/*VENDOR*/', '// PeerJS (MIT) + qrcode-generator (MIT)\n' + vendor(LIVE / 'node_modules/peerjs/dist/peerjs.min.js') + '\n' + vendor(LIVE / 'node_modules/qrcode-generator/dist/qrcode.js'))
page = page.replace('/*TRYSTERO*/', '// Trystero (MIT)\n' + vendor(src / 'trystero.min.js'))
page = page.replace('/*SCRIPT*/', '\n'.join(js))
out = pathlib.Path(__file__).parent / 'dist' / 'index.html'
out.write_text(page)
print(len(page), 'bytes')
