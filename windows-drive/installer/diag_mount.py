"""CI only: which WinFsp-FUSE options mount (each try in its own process)."""
import subprocess
import sys

TRIES = {
    "long-prefix": {"_extra": [r"--VolumePrefix=\TeleStore\Drive"], "uid": -1, "gid": -1, "volname": "TeleStore"},
    "long-unc": {"_extra": [r"--UNC=\TeleStore\Drive"], "uid": -1, "gid": -1, "volname": "TeleStore"},
    "plain": {},
    "uid": {"uid": -1, "gid": -1},
    "volname": {"volname": "TeleStore"},
    "prefix": {"VolumePrefix": r"\TeleStore\Drive"},
    "prefix-lower": {"VolumePrefix": r"\telestore\drive"},
    "all": {"uid": -1, "gid": -1, "volname": "TeleStore", "VolumePrefix": r"\TeleStore\Drive"},
    "fixed": {"uid": -1, "gid": -1, "volname": "TeleStore"},
}
CHILD = r'''
import os, sys, threading, time, json, mfusepy
opts = json.loads(sys.argv[1])
extra = opts.pop("_extra", [])
if extra:
    import ctypes
    real = mfusepy.fuse_main_real
    def patched(argc, argv, *rest):
        args = [argv[i] for i in range(argc)]
        args = args[:1] + [e.encode() for e in extra] + args[1:]
        print("ARGS", args, flush=True)
        new = (ctypes.c_char_p * len(args))(*args)
        return real(len(args), new, *rest)
    mfusepy.fuse_main_real = patched
class Ops:
    def getattr(self, path, fh=None):
        if path == "/": return {"st_mode": 0o40755, "st_nlink": 2}
        raise OSError(2, "no")
    def readdir(self, path, fh): return [".", ".."]
def watch():
    for _ in range(50):
        if os.path.isdir("Q:\\"):
            print("MOUNTED", flush=True); os._exit(0)
        time.sleep(0.2)
    print("NOT MOUNTED", flush=True); os._exit(3)
threading.Thread(target=watch, daemon=True).start()
mfusepy.FUSE(Ops(), "Q:", foreground=True, **opts)
print("FUSE returned", flush=True)
'''
import json
for name, opts in TRIES.items():
    r = subprocess.run([sys.executable, "-c", CHILD, json.dumps(opts)], capture_output=True, text=True, timeout=60)
    print(f"{name:14} rc={r.returncode} {r.stdout.strip()} | {r.stderr.strip()[-300:]}")
