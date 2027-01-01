"""把 XLSX ZIP 条目的时间戳和顺序固定，便于审核输出哈希复现。"""
from pathlib import Path
import os
import sys
import tempfile
import zipfile

path = Path(sys.argv[1])
with zipfile.ZipFile(path, 'r') as source:
    entries = [(info.filename, source.read(info.filename), info.compress_type) for info in source.infolist()]
fd, temporary = tempfile.mkstemp(prefix='xlsx-normalize-', suffix='.zip', dir=path.parent)
os.close(fd)
try:
    with zipfile.ZipFile(temporary, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as target:
        for name, data, compression in sorted(entries):
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = compression
            info.external_attr = 0o600 << 16
            target.writestr(info, data, compress_type=compression, compresslevel=9)
    os.replace(temporary, path)
finally:
    if os.path.exists(temporary):
        os.unlink(temporary)
