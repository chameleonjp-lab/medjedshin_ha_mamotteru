import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from html.parser import HTMLParser
from urllib.parse import urlsplit

base = Path(sys.argv[1]).resolve()
entry = base / 'index.html'
class Page(HTMLParser):
    scripts, images, inline = [], {}, []
    capture = False
    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == 'base':
            raise ValueError('unexpected base element')
        if tag in ('script', 'meta') and len(a) != len(attrs):
            raise ValueError('duplicate script or metadata attribute')
        if tag == 'script':
            if 'src' in a: self.scripts.append(a['src'])
            else: self.capture = True; self.inline.append('')
        if tag == 'meta':
            key = a.get('property', a.get('name'))
            if key in ('og:image', 'twitter:image'):
                if key in self.images:
                    raise ValueError('duplicate image metadata')
                self.images[key] = a.get('content')
    def handle_data(self, data):
        if self.capture: self.inline[-1] += data
    def handle_endtag(self, tag):
        if tag == 'script': self.capture = False

def require(condition, why):
    if not condition: raise SystemExit(why)
def regular(path):
    parts = Path(path).parts
    require(bool(parts) and all(p not in ('.', '..', '/') for p in parts), f'unsafe stage path: {path}')
    obj = base
    for part in parts:
        obj = obj / part
        require(not obj.is_symlink(), f'symlink in stage: {obj}')
    require(obj.is_file() and obj.stat().st_size > 0, f'missing/empty stage file: {path}')
    return obj

p = Page()
p.feed(entry.read_text(encoding='utf-8'))
scripts = ['vendor/three.r128.min.js','ranking-client.js','translations.js','localization.js']
assets = ['assets/pc_models_library.js','assets/pc-graphics.js','assets/social-card-v1.jpg','vendor/three.LICENSE.txt']
require([urlsplit(s).path.removeprefix('./') for s in p.scripts] == scripts and
        all(not urlsplit(s).scheme and not urlsplit(s).netloc for s in p.scripts), 'wrong script order or nonlocal dependency')
require(len(p.inline) == 1 and bool(p.inline[0].strip()), 'missing game bootstrap')
loaded = re.findall(r"loadGraphicsScript\('\./([^'?]+)(?:\?[^']*)?'",p.inline[0])
require(loaded == assets[:2], f'model script reference changed: {loaded}')
expected_image = 'https://chameleonjp-lab.github.io/medjedshin_ha_mamotteru/' + assets[2]
require(p.images == {'og:image':expected_image,'twitter:image':expected_image}, 'sharing metadata does not match the stage')
actual = {str(x.relative_to(base)) for x in base.rglob('*') if x.is_file() or x.is_symlink()}
require(actual == set(scripts+assets+['index.html']), f'staged paths differ: {sorted(actual ^ set(scripts+assets+["index.html"]))}')
for path in scripts+assets+['index.html']: regular(path)
for s in scripts+assets[:2]: subprocess.run(['node','--check',str(regular(s))],check=True)
with tempfile.TemporaryDirectory() as temp:
    script=Path(temp)/'bootstrap.js';script.write_text(p.inline[0],encoding='utf-8')
    subprocess.run(['node','--check',str(script)],check=True)
print('PASS: 9 exact stage paths, local ordered entry scripts, lazy dependencies, sharing paths, 7 JavaScript syntax checks')
