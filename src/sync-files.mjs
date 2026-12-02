// Run the same archive reader/writer locally and over SSH without installing a server component.
export const fileHelper = String.raw`
import fcntl, hashlib, json, os, re, shutil, stat, subprocess, sys, tempfile, uuid, zipfile
from pathlib import Path

HISTORY = '.orca-handoff/conversation.md'
HEADER = '# Orca 会话接续\n'


def fail(text):
    raise ValueError(text)


def encoded(value):
    return json.dumps(value, ensure_ascii=True, separators=(',', ':'), sort_keys=True).encode()


def sha(value):
    return hashlib.sha256(value).hexdigest()


def sync_base(path):
    base = Path(path).expanduser()
    base.mkdir(mode=0o700, parents=True, exist_ok=True)
    if base.is_symlink() or not base.is_dir() or base.stat().st_uid != os.getuid():
        fail('同步目录的归属无效。')
    return base.resolve()


def git(root, *args, data=None, output=None, optional=False):
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_OPTIONAL_LOCKS='0', GIT_TERMINAL_PROMPT='0', GIT_NO_REPLACE_OBJECTS='1')
    p = subprocess.run(
        ['git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', str(root), *args],
        input=data,
        stdout=output or subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
    )
    if p.returncode and not optional:
        fail('Git ' + args[0] + ' 失败：' + p.stderr.decode(errors='replace').strip()[-240:])
    return p.stdout if not p.returncode else None


def split0(raw):
    return [os.fsdecode(p) for p in raw.split(b'\0') if p]


def marker_name(name):
    return '.orca-sync-receipt' if name.casefold() != '.orca-sync-receipt' else '.orca-sync-receipt-1'


def has_history(root):
    history = root / HISTORY
    if history.parent.is_symlink() or history.is_symlink() or not history.is_file():
        return False
    with history.open('rb') as f:
        return f.readline(256) == HEADER.encode()


def proof(base):
    repo = sync_base(base) / '.orca-connection-check'
    if not repo.exists():
        with tempfile.TemporaryDirectory(dir=repo.parent) as tmp:
            stage = Path(tmp) / 'check'
            stage.mkdir()
            git(stage, 'init', '-q', '--template=')
            (stage / '.git' / 'orca-connection-check-v1').touch()
            try:
                stage.rename(repo)
            except OSError:
                if not repo.exists():
                    raise
    if (
        repo.is_symlink()
        or (repo / '.git').is_symlink()
        or not (repo / '.git' / 'orca-connection-check-v1').is_file()
    ):
        fail('用于核对 SSH 主机的目录发生冲突。')
    with (repo / '.git' / 'orca-connection.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if git(repo, 'cat-file', '-e', 'HEAD:identity', optional=True) is None:
            (repo / 'identity').write_text(str(uuid.uuid4()))
            git(repo, 'add', '--', 'identity')
            git(
                repo,
                '-c',
                'user.name=Orca',
                '-c',
                'user.email=sync@localhost',
                '-c',
                'commit.gpgSign=false',
                'commit',
                '-qm',
                'Orca SSH filesystem identity',
                '--',
                'identity',
            )
        return dict(path=str(repo), head=git(repo, 'rev-parse', 'HEAD').strip().decode())


def safe_name(name):
    if (
        not name
        or not isinstance(name, str)
        or '\0' in name
        or any(s in ('', '.', '..') or s.casefold() == '.git' for s in name.split('/'))
    ):
        fail('项目中存在无法安全还原的相对路径。')
    return name


def signature(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def parts_of_git(root):
    if git(root, 'rev-parse', '--is-shallow-repository').strip() == b'true':
        fail('请先补全浅克隆的提交历史，再同步 Git 项目。')
    head = (git(root, 'rev-parse', '--verify', 'HEAD', optional=True) or b'').strip().decode()
    ref = os.fsdecode((git(root, 'symbolic-ref', '-q', 'HEAD', optional=True) or b'').strip())
    index = git(root, 'ls-files', '--stage', '-z')
    objects = set()
    for entry in index.split(b'\0'):
        if not entry:
            continue
        mode, oid, stage = entry.split(b'\t', 1)[0].split()
        if mode == b'160000':
            fail('项目包含 Git 子模块，请单独同步各工作区。')
        objects.add(oid)
    if head:
        objects.add(head.encode())
    flags = git(root, 'ls-files', '-v', '-z').split(b'\0')
    if any(p and (p[:1].islower() or p[:1] == b'S') for p in flags):
        fail('工作树含有 assume-unchanged 或 skip-worktree 索引项，请先处理后同步。')

    def added(visibility):
        return set(
            split0(
                git(
                    root,
                    'diff',
                    '--cached',
                    visibility,
                    '--no-ext-diff',
                    '--no-renames',
                    '--name-only',
                    '--diff-filter=A',
                    '-z',
                )
            )
        )

    intent = sorted(added('--ita-visible-in-index') - added('--ita-invisible-in-index'))
    meta = dict(
        head=head,
        ref=ref,
        fmt=git(root, 'rev-parse', '--show-object-format').strip().decode(),
        index=sha(index),
        intent=intent,
    )
    return meta, index, objects


def list_paths(root, is_git):
    if is_git:
        files = set(split0(git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard')))
        # History must travel even when Git ignores the handoff directory.
        if os.path.lexists(root / HISTORY.split('/')[0]):
            files.add(HISTORY.split('/')[0])
        if not (root / HISTORY.split('/')[0]).is_symlink() and os.path.lexists(root / HISTORY):
            files.add(HISTORY)
        paths = set()
        for name in sorted(files):
            safe_name(name.rstrip('/'))
            path = root
            for part in name.rstrip('/').split('/'):
                path = path / part
                if not os.path.lexists(path):
                    break  # deleted tracked file
                paths.add(path.relative_to(root).as_posix())
                if path.is_symlink() or not path.is_dir():
                    break
                if os.path.lexists(path / '.git'):
                    fail('项目内包含独立 Git 仓库，请分别选择要同步的项目。')
        return sorted(paths)
    found = []

    def visit(folder):
        for child in folder.iterdir():
            name = safe_name(child.relative_to(root).as_posix())
            found.append(name)
            if not child.is_symlink() and child.is_dir():
                visit(child)

    visit(root)
    return sorted(found)


def transfer(source, dest, digest):
    while True:
        block = source.read(1024 * 1024)
        if not block:
            break
        digest.update(block)
        dest.write(block)


def pack(root, kind):
    root = Path(root).resolve(strict=True)
    if not root.is_dir() or root == Path('/') or root == Path.home().resolve():
        fail('请选择具体的项目目录。')
    is_git = os.path.lexists(root / '.git')
    if kind == 'git' and not is_git:
        fail('所选 Git 工作树缺少 .git。')
    delta = sys.stdin.buffer.read()
    marker = root.parent / marker_name(root.name)
    if (
        delta
        and re.fullmatch('copy-[0-9a-f]{24}', root.parent.name)
        and marker.is_file()
        and not marker.is_symlink()
    ):
        old = json.loads(marker.read_bytes())
        if old.get('name') == root.name and old.get('hasHistory') and not has_history(root):
            fail('原副本的交接记录已移动或删除。请恢复 .orca-handoff/conversation.md 后重试。')
    names = list_paths(root, is_git)
    tracked = []
    rows = []
    with zipfile.ZipFile(sys.stdout.buffer, 'w', allowZip64=True) as z:
        meta = None
        if is_git:
            meta, index, objects = parts_of_git(root)
            z.writestr('index', index)
            if objects:
                with tempfile.TemporaryFile() as packfile:
                    git(
                        root,
                        'pack-objects',
                        '--stdout',
                        '--revs',
                        data=b'\n'.join(sorted(objects)) + b'\n',
                        output=packfile,
                    )
                    packfile.seek(0)
                    with z.open('pack', 'w', force_zip64=True) as out:
                        shutil.copyfileobj(packfile, out)
        for i, name in enumerate(names):
            path = root / name
            st = path.lstat()
            tracked.append((path, signature(st)))
            row = dict(name=name, mode=stat.S_IMODE(st.st_mode) & 0o777)
            if stat.S_ISDIR(st.st_mode):
                row['type'] = 'dir'
            elif stat.S_ISLNK(st.st_mode):
                row.update(type='link', target=os.readlink(path))
            elif stat.S_ISREG(st.st_mode):
                digest = hashlib.sha256()
                with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as src, z.open(
                    str(i), 'w', force_zip64=True
                ) as out:
                    if signature(os.fstat(src.fileno())) != signature(st):
                        fail('打包期间项目已变化，请重试。')
                    transfer(src, out, digest)
                row.update(type='file', hash=digest.hexdigest())
            else:
                fail('项目包含套接字或设备文件，无法复制：' + name)
            rows.append(row)
        if (
            list_paths(root, is_git) != names
            or any(signature(p.lstat()) != sig for p, sig in tracked)
            or (is_git and parts_of_git(root)[0] != meta)
        ):
            fail('打包期间项目已变化，请在保存完成后重试。')
        z.writestr('manifest', encoded(dict(files=rows, git=meta, delta=sha(delta))))
        z.writestr('delta', delta)


def rebuild_git(root, z, meta):
    if os.path.lexists(root / '.git'):
        fail('目标文件名与 Git 元数据冲突。')
    git(root, 'init', '--quiet', '--template=', '--object-format=' + meta['fmt'])
    if 'pack' in z.namelist():
        with tempfile.TemporaryFile() as f:
            with z.open('pack') as packed:
                shutil.copyfileobj(packed, f)
            f.seek(0)
            # index-pack reads the archive from disk without holding Git history in memory.
            p = subprocess.run(
                ['git', '-C', str(root), 'index-pack', '--stdin', '--strict'],
                stdin=f,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                env={k: v for k, v in os.environ.items() if not k.startswith('GIT_')},
            )
            if p.returncode:
                fail('Git 对象包校验失败。')
    ref, head = meta['ref'], meta['head']
    if ref:
        if not ref.startswith('refs/heads/'):
            fail('无法还原这个 Git 分支引用。')
        git(root, 'check-ref-format', ref)
        git(root, 'symbolic-ref', 'HEAD', ref)
    if head:
        git(root, 'update-ref', *([] if ref else ['--no-deref']), 'HEAD', head)
    index = z.read('index')
    if sha(index) != meta['index']:
        fail('Git 索引校验失败。')
    git(root, 'update-index', '-z', '--index-info', data=index)
    if meta['intent']:
        paths = b''.join(os.fsencode(safe_name(s)) + b'\0' for s in meta['intent'])
        git(root, 'update-index', '--force-remove', '-z', '--stdin', data=paths)
        git(
            root,
            '--literal-pathspecs',
            'add',
            '-N',
            '--pathspec-from-file=-',
            '--pathspec-file-nul',
            data=paths,
        )
    if git(root, 'ls-files', '--stage', '-z') != index:
        fail('目标 Git 暂存区与来源不一致。')


def install(base, origin, name, checksum):
    name = safe_name(name)
    if '/' in name:
        fail('项目目录名无效。')
    base = sync_base(base)
    with tempfile.TemporaryDirectory(prefix='.incoming-', dir=base) as temp:
        tmp = Path(temp)
        with tempfile.TemporaryFile(dir=tmp) as packet:
            digest = hashlib.sha256()
            transfer(sys.stdin.buffer, packet, digest)
            if digest.hexdigest() != checksum:
                fail('传输校验失败，请重试。')
            with zipfile.ZipFile(packet) as z:
                manifest = z.read('manifest')
                data = json.loads(manifest)
                key = sha(origin.encode() + b'\0' + manifest)
                final = base / ('copy-' + key[:24])
                marker = marker_name(name)
                receipt = dict(key=key, name=name, kind='git' if data['git'] else 'folder')

                def result(reused):
                    # Copies produced before the marker was renamed remain reusable.
                    receipt_file = final / marker
                    if not os.path.lexists(receipt_file) and name.casefold() != 'receipt.json':
                        receipt_file = final / 'receipt.json'
                    if (
                        final.is_symlink()
                        or receipt_file.is_symlink()
                        or not receipt_file.is_file()
                        or (final / name).is_symlink()
                        or not (final / name).is_dir()
                    ):
                        fail('已有目标与同步记录不符，请检查目标目录。')
                    saved = json.loads(receipt_file.read_bytes())
                    if any(saved.get(k) != v for k, v in receipt.items()):
                        fail('目标副本的校验记录不匹配。')
                    if data['delta'] != sha(b'') and not has_history(final / name):
                        fail('目标副本的交接记录已移动或删除，请恢复后重试。')
                    return dict(path=str(final / name), kind=receipt['kind'], reused=reused, key=key)

                if os.path.lexists(final):
                    return result(True)
                stage = tmp / 'ready'
                stage.mkdir(mode=0o700)
                root = stage / name
                root.mkdir(mode=0o700)
                dirs = []
                for i, row in enumerate(data['files']):
                    path = root / safe_name(row['name'])
                    if path.parent.resolve(strict=True) != path.parent or os.path.lexists(path):
                        fail('目标文件名或链接发生冲突：' + row['name'])
                    mode = row['mode'] & 0o777
                    if row['type'] == 'dir':
                        path.mkdir(mode=0o700)
                        dirs.append((path, mode))
                    elif row['type'] == 'link':
                        path.symlink_to(row['target'])
                    elif row['type'] == 'file':
                        digest = hashlib.sha256()
                        with z.open(str(i)) as src, path.open('xb') as out:
                            transfer(src, out, digest)
                        if digest.hexdigest() != row['hash']:
                            fail('项目文件校验失败。')
                        path.chmod(mode)
                    else:
                        fail('未知的文件类型。')
                if data['git']:
                    rebuild_git(root, z, data['git'])
                delta = z.read('delta')
                if sha(delta) != data['delta']:
                    fail('交接记录校验失败。')
                if delta:
                    history = root / HISTORY
                    if history.parent.is_symlink() or history.is_symlink():
                        fail('会话历史路径与符号链接冲突。')
                    history.parent.mkdir(mode=0o700, exist_ok=True)
                    if history.exists():
                        with history.open('rb') as old:
                            if old.readline(256) != HEADER.encode():
                                fail('项目已有同名交接文件，请先改名。')
                    with history.open('ab') as out:
                        if out.tell() == 0:
                            out.write(HEADER.encode())
                            legacy = root / 'conversation.md'
                            if not legacy.is_symlink() and legacy.is_file():
                                with legacy.open('rb') as old:
                                    prefix = old.read(1024).decode('utf8', errors='replace')
                                    if re.match(
                                        r'^#[^\n]{1,180}\n\n来源会话 \x60(?:orca_session_id:)?[0-9a-fA-F-]{36}\x60',
                                        prefix,
                                    ):
                                        old.seek(0)
                                        out.write('\n## 较早的交接记录\n\n'.encode())
                                        shutil.copyfileobj(old, out)
                        out.write(delta)
                    if data['git']:
                        info = root / '.git' / 'info'
                        info.mkdir(exist_ok=True)
                        with (info / 'exclude').open('a') as f:
                            f.write('\n/.orca-handoff/\n')
                for path, mode in reversed(dirs):
                    path.chmod(mode)
                (stage / marker).write_bytes(encoded(dict(receipt, hasHistory=has_history(root))))
                try:
                    stage.rename(final)
                except OSError:
                    if os.path.lexists(final):
                        return result(True)
                    raise
                return result(False)


try:
    os.umask(0o077)
    if sys.argv[1] == 'pack':
        pack(sys.argv[2], sys.argv[3])
    elif sys.argv[1] == 'install':
        print(json.dumps(install(*sys.argv[2:])))
    elif sys.argv[1] == 'proof':
        print(json.dumps(proof(sys.argv[2])))
    else:
        fail('未知的传输操作。')
except Exception as e:
    print(str(e)[:400], file=sys.stderr)
    sys.exit(1)
`
