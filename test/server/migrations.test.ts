import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { migrate, migrations } from "../../src/server/db/migrations";

describe("Datenbank-Migrationen", () => {
  it("übernimmt bei bestehenden Postfächern den letzten fehlerfreien Abruf als letzten erfolgreichen", () => {
    const db = new Database(":memory:");
    // Stand vor dem Update: nur die Migrationen 1 und 2
    db.exec("CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
    for (const m of migrations.filter((x) => x.id <= 2)) {
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, 0)").run(m.id, m.name);
    }
    const insert = db.prepare(
      `INSERT INTO mailboxes (email, from_name, auth_type, smtp_host, smtp_port, smtp_security, imap_host, imap_port, imap_security, username, secret_enc,
         daily_limit, warmup_enabled, warmup_started_at, signature, imap_enabled, created_at, imap_last_poll_at, imap_error)
       VALUES (?, 'Max', 'smtp', 'smtp.example.de', 465, 'ssl', 'imap.example.de', 993, 'ssl', ?, 'x', 30, 0, 0, '', 1, 0, ?, ?)`,
    );
    insert.run("ok@absender.de", "ok@absender.de", 1_000, null);
    insert.run("kaputt@absender.de", "kaputt@absender.de", 2_000, "Zeitüberschreitung");
    insert.run("neu@absender.de", "neu@absender.de", null, null);

    migrate(db);

    expect(db.prepare("SELECT email, imap_last_success_at FROM mailboxes ORDER BY id").all()).toEqual([
      { email: "ok@absender.de", imap_last_success_at: 1_000 },
      { email: "kaputt@absender.de", imap_last_success_at: null },
      { email: "neu@absender.de", imap_last_success_at: null },
    ]);
    expect((db.prepare("SELECT MAX(id) AS id FROM schema_migrations").get() as { id: number }).id).toBe(3);
    migrate(db); // erneuter Start ändert nichts
    db.close();
  });
});
