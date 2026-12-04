# Swap two names in a folder as fast as the kernel allows (renameat2 with RENAME_EXCHANGE): a folder and a link to a
# folder outside, as a command running during an undo could. For the restore tests: `python3 -I exchange.py FOLDER A B`.
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
AT_FDCWD = -100
RENAME_EXCHANGE = 2
os.chdir(sys.argv[1])
a, b = sys.argv[2].encode(), sys.argv[3].encode()
while True:
    if libc.renameat2(AT_FDCWD, a, AT_FDCWD, b, RENAME_EXCHANGE) != 0:
        sys.exit('renameat2 failed %d' % ctypes.get_errno())
