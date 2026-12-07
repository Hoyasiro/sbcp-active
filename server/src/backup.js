'use strict';
// 자동 백업: 하루 한 번 DB 파일을 backups 폴더에 날짜별로 복사하고, 오래된 것은 지운다.
// NAS에서는 DATA_DIR을 NAS 공유 폴더에 두므로 원장님 PC(Y:)에서도 백업 파일이 보인다.

const fs = require('node:fs');
const path = require('node:path');

class Backups {
  constructor(db, dataDir, { keepDays = 30, now = () => new Date() } = {}) {
    this.db = db;
    this.dir = path.join(dataDir, 'backups');
    this.keepDays = keepDays;
    this.now = now;
    fs.mkdirSync(this.dir, { recursive: true });
  }

  // 같은 이름이 있으면 덮어쓰지 않는다
  snapshot(name) {
    const file = path.join(this.dir, name);
    if (fs.existsSync(file)) return file;
    this.db.prepare('VACUUM INTO ?').run(file);
    return file;
  }

  daily(dateStr) {
    const file = this.snapshot(`sbcp-${dateStr}.db`);
    this.prune();
    return file;
  }

  beforeImport(stamp) {
    return this.snapshot(`before-import-${stamp}.db`);
  }

  list() {
    return fs.readdirSync(this.dir)
      .filter((f) => f.endsWith('.db'))
      .map((f) => {
        const st = fs.statSync(path.join(this.dir, f));
        return { name: f, size: st.size, at: st.mtime.toISOString() };
      })
      .sort((a, b) => (a.name < b.name ? 1 : -1));
  }

  // 날짜별 자동 백업만 정리한다 (불러오기 직전 백업은 원장님이 직접 지울 때까지 둔다)
  prune() {
    const cutoff = new Date(this.now().getTime() - this.keepDays * 24 * 60 * 60 * 1000);
    for (const f of fs.readdirSync(this.dir)) {
      const m = /^sbcp-(\d{4}-\d{2}-\d{2})\.db$/.exec(f);
      if (m && new Date(`${m[1]}T00:00:00`) < cutoff) fs.unlinkSync(path.join(this.dir, f));
    }
  }
}

module.exports = { Backups };
