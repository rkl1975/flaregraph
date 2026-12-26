#!/usr/bin/env python3
"""Unit tests for static D1 tenant_id scoping invariants."""

from __future__ import annotations

from pathlib import Path
import tempfile
import unittest

from _helpers import LINT, DiffBaseTestCase, scaffold_minimal_repo


class SqlTenantInvariantTests(DiffBaseTestCase):
    def test_static_tenant_sql_parser_and_hash_only_allowlist(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            scaffold_minimal_repo(root)

            # 1. Passing scoped queries, conditions builder (including safe pushes & parenthesized OR), IN (${placeholders})
            (root / "src" / "good.ts").write_text(
                "db.prepare(`SELECT uuid FROM episodes WHERE tenant_id = ? AND uuid IN (${placeholders})`);\n"
                "db.prepare('SELECT uuid FROM episodes WHERE (group_id = ? OR group_id IS NULL) AND tenant_id = ?');\n"
                "db.prepare('SELECT e.uuid FROM episodes e JOIN entities n ON n.tenant_id = e.tenant_id AND n.uuid = e.uuid WHERE e.tenant_id = ?');\n"
                "db.prepare('SELECT e.uuid FROM entities e JOIN entities_fts f ON e.rowid = f.rowid WHERE e.tenant_id = ?');\n"
                "db.prepare('INSERT INTO ingestion_dlq (id, tenant_id, group_id) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET group_id = excluded.group_id WHERE ingestion_dlq.tenant_id = excluded.tenant_id');\n"
                "const conditions = ['tenant_id = ?', '(source = ? OR target = ?)'];\n"
                "conditions.push(`group_id IN (${placeholders})`);\n"
                "conditions.push('invalid_at IS NULL');\n"
                "db.prepare(`SELECT uuid FROM episodes WHERE ${conditions.join(' AND ')}`);\n"
                "const sqlOk = 'SELECT uuid FROM episodes WHERE tenant_id = ?';\n"
                "env.DB!.prepare(sqlOk);\n"
                "db.prepare(\n  // don't break on apostrophe comment\n  'SELECT uuid FROM episodes WHERE tenant_id = ?'\n);\n"
                "const rx = /abc/g; rx.exec(str);\n",
                encoding="utf-8",
            )
            self.assertEqual(LINT.check_static_tenant_scoping(root), [])

            # 2. Bad queries: assert every single line is caught individually
            bad_lines = [
                "db.prepare('SELECT tenant_id FROM episodes WHERE uuid = ?');",
                "db.prepare('DELETE FROM episodes /* tenant_id = ? */ WHERE uuid = ?');",
                "db.prepare('SELECT (SELECT COUNT(*) FROM edges) AS c FROM episodes WHERE tenant_id = ?');",
                "db.prepare('SELECT uuid FROM episodes WHERE tenant_id = ? OR uuid = ?');",
                "db.prepare('SELECT uuid FROM episodes WHERE (tenant_id = ? OR uuid = ?)');",
                "db.prepare('SELECT uuid FROM episodes WHERE active = 1 AND (tenant_id = ? OR uuid = ?)');",
                "db.prepare('SELECT uuid FROM episodes WHERE NOT (tenant_id = ?)');",
                "db.prepare('SELECT * FROM episodes e LEFT JOIN entities n ON n.tenant_id = ? WHERE e.uuid = ?');",
                "db.prepare('SELECT uuid FROM episodes WHERE tenant_id = tenant_id');",
                "db.prepare('SELECT uuid FROM episodes WHERE (tenant_id = tenant_id) AND tenant_id = ?');",
                "db.prepare('SELECT rowid FROM entities_fts WHERE entities_fts MATCH ?');",
                "db.exec('DELETE FROM episodes WHERE uuid = ?');",
                "db.prepare('INSERT INTO episodes SELECT * FROM edges');",
                "db.prepare(dynamicSqlVar);",
                "db.prepare(`SELECT uuid FROM ${tbl} WHERE tenant_id = ?`);",
                "db.prepare('WITH c AS (SELECT uuid FROM episodes) SELECT uuid FROM c WHERE tenant_id = ?');",
                "db.prepare('SELECT uuid FROM episodes WHERE tenant_id = ? UNION SELECT uuid FROM edges');",
                "db.prepare('SELECT uuid FROM episodes WHERE tenant_id = ? EXCEPT SELECT uuid FROM edges');",
                "db.prepare('SELECT uuid FROM episodes WHERE tenant_id = ? INTERSECT SELECT uuid FROM edges');",
                "db.exec('SELECT uuid FROM episodes WHERE tenant_id = ? LIMIT 1; DELETE FROM episodes');",
                "db.prepare('SELECT t.id FROM tenants t, episodes e WHERE t.id = ?');",
                "db.prepare('SELECT uuid FROM \"episodes\" WHERE uuid = ?');",
                "db.prepare('SELECT uuid FROM main.episodes WHERE uuid = ?');",
                "db.prepare('SELECT uuid FROM episodes WHERE tenant_id IN (tenant_id)');",
                "db.prepare(`SELECT uuid FROM episodes WHERE tenant_id = ${rawExpr}`);",
                "db.prepare('SELECT uuid FROM episodes WHERE tenant_id = ?' + evil + '');",
                "const badExec = 'DELETE FROM episodes'; d1.exec(badExec);",
                "const okConds = ['tenant_id = ?']; const otherConds = ['uuid = ?']; db.prepare(`SELECT uuid FROM episodes WHERE ${okConds.join(' OR ')}`);",
                "const ok2 = ['tenant_id = ?']; db.prepare(`WITH c AS (SELECT uuid FROM edges) SELECT uuid FROM episodes WHERE ${ok2.join(' AND ')}`);",
                "const commentConds = ['/* tenant_id = ? */ uuid = ?']; db.prepare(`SELECT uuid FROM episodes WHERE ${commentConds.join(' AND ')}`);",
                "env.DB!.prepare('SELECT uuid FROM episodes WHERE uuid = ?');",
                "db?.prepare('SELECT uuid FROM episodes WHERE uuid = ?');",
                "env.DB?.exec('DELETE FROM episodes WHERE uuid = ?');",
                "const orElemConds = ['tenant_id = ?', 'group_id = ? OR uuid = ?']; db.prepare(`SELECT uuid FROM episodes WHERE ${orElemConds.join(' AND ')}`);",
                "const dynElemConds = ['tenant_id = ?', extraClause]; db.prepare(`SELECT uuid FROM episodes WHERE ${dynElemConds.join(' AND ')}`);",
                "const interpElemConds = ['tenant_id = ?', `group_id = ${rawG}`]; db.prepare(`SELECT uuid FROM episodes WHERE ${interpElemConds.join(' AND ')}`);",
                "const pushOrConds = ['tenant_id = ?']; pushOrConds.push('a = ? OR b = ?'); db.prepare(`SELECT uuid FROM episodes WHERE ${pushOrConds.join(' AND ')}`);",
                "const pushDynConds = ['tenant_id = ?']; pushDynConds.push(extraFilter); db.prepare(`SELECT uuid FROM episodes WHERE ${pushDynConds.join(' AND ')}`);",
                "const pushMultiConds = ['tenant_id = ?']; pushMultiConds.push('a = ?', 'b = ? OR c = ?'); db.prepare(`SELECT uuid FROM episodes WHERE ${pushMultiConds.join(' AND ')}`);",
                "const tautConds = ['tenant_id = ?', 'tenant_id = tenant_id']; db.prepare(`SELECT uuid FROM episodes WHERE ${tautConds.join(' AND ')}`);",
                "const unbalConds = ['tenant_id = ?', ') OR (1 = 1']; db.prepare(`SELECT uuid FROM episodes WHERE ${unbalConds.join(' AND ')}`);",
                "let mutableSql = 'SELECT uuid FROM episodes WHERE tenant_id = ?'; db.prepare(mutableSql);",
                "db.prepare('DELETE FROM episodes WHERE uuid = ? RETURNING tenant_id = ?');",
                "let cLet = ['tenant_id = ?']; cLet = ['uuid = ?']; db.prepare(`SELECT uuid FROM episodes WHERE ${cLet.join(' AND ')}`);",
                "const cIdx = ['tenant_id = ?']; cIdx[0] = 'uuid = ?'; db.prepare(`SELECT uuid FROM episodes WHERE ${cIdx.join(' AND ')}`);",
                "const cSpl = ['tenant_id = ?']; cSpl.splice(0, 1, 'uuid = ?'); db.prepare(`SELECT uuid FROM episodes WHERE ${cSpl.join(' AND ')}`);",
                "const cUnsh = ['tenant_id = ?']; cUnsh.unshift('1=1 OR uuid = ?'); db.prepare(`SELECT uuid FROM episodes WHERE ${cUnsh.join(' AND ')}`);",
                "const cLen = ['tenant_id = ?']; cLen.length = 0; db.prepare(`SELECT uuid FROM episodes WHERE ${cLen.join(' AND ')}`);",
                "const cOpt = ['tenant_id = ?']; cOpt?.push('1=1 OR uuid = ?'); db.prepare(`SELECT uuid FROM episodes WHERE ${cOpt.join(' AND ')}`);",
                "function f1() { const sc = ['tenant_id = ?']; } function f2(sc: string[]) { db.prepare(`SELECT uuid FROM episodes WHERE ${sc.join(' AND ')}`); }",
                "function g1() { const qs = 'SELECT uuid FROM episodes WHERE tenant_id = ?'; } function g2(qs: string) { db.prepare(qs); }",
                "db.prepare(\n  // don't scan\n  'SELECT uuid FROM episodes WHERE uuid = ?'\n);",
                "db.prepare('UPDATE OR IGNORE episodes SET name = ? WHERE uuid = ?');",
                "db.prepare?.('SELECT uuid FROM episodes WHERE uuid = ?');",
                "db.prepare<Row>('SELECT uuid FROM episodes WHERE uuid = ?');",
                "db.prepare(`DELETE FROM entities WHERE ${scope.clause}`);",
                "db.prepare(`SELECT uuid FROM episodes WHERE tenant_id = ? ${fooGroupClause}`);",
                "db.prepare('INSERT INTO ingestion_dlq (id, tenant_id) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET tenant_id = excluded.tenant_id');",
                "db.prepare('INSERT INTO ingestion_dlq (id, tenant_id) SELECT id, tenant_id FROM ingestion_dlq WHERE tenant_id = ? ON CONFLICT(id) DO UPDATE SET tenant_id = excluded.tenant_id');",
                "db.prepare('SELECT e.uuid FROM episodes e LEFT JOIN entities n ON n.uuid = e.uuid WHERE e.tenant_id = ?');",
                "db['prepare']('SELECT uuid FROM episodes');",
                "db[\"exec\"]('DELETE FROM episodes');",
                "db.prepare('SELECT uuid FROM episodes WHERE tenant_id = ?\\nOR 1=1');",
                "db.prepare('WITH s AS (SELECT tenant_id FROM tenants WHERE tenant_id = ?) SELECT e.* FROM s JOIN edges e ON e.tenant_id = s.tenant_id WHERE s.tenant_id = ?');",
                "db.prepare('SELECT e.uuid FROM episodes e JOIN edges ed ON ed.tenant_id = e.tenant_id OR 1=1 WHERE e.tenant_id = ?');",
                "db.prepare('SELECT uuid FROM (episodes) WHERE uuid = ?');",
                "db.prepare('WITH episodes AS (SELECT 1 AS tenant_id) SELECT * FROM main.episodes WHERE uuid = ?');",
                "db.prepare(`SELECT uuid FROM episodes ${join} WHERE tenant_id = ?`);",
                "const replacedSql = 'SELECT uuid FROM episodes WHERE tenant_id = ?'.replace('tenant_id', 'uuid'); db.prepare(replacedSql);",
                "const concatSql = 'SELECT uuid FROM episodes WHERE tenant_id = ?'.concat(' OR 1=1'); db.prepare(concatSql);",
                "const cmtConds = ['tenant_id = ?', \"' OR 1=1 --\"]; db.prepare(`SELECT uuid FROM episodes WHERE ${cmtConds.join(' AND ')}`);",
                "const { prepare } = db; prepare('SELECT * FROM episodes');",
                "const bound = db.prepare.bind(db); bound('SELECT * FROM episodes');",
                "db /* bypass */.prepare('SELECT * FROM episodes');",
                "const m = 'prepare'; db[m]('SELECT * FROM episodes');",
                'db["\\u0070repare"]("SELECT * FROM episodes");',
                "const d = env.DB; const { exec } = d;",
            ]
            (root / "src" / "bad.ts").write_text("\n".join(bad_lines) + "\n", encoding="utf-8")
            errs = LINT.check_static_tenant_scoping(root)
            expected_lineno = 1
            for entry in bad_lines:
                self.assertTrue(
                    any(
                        f"src/bad.ts:{expected_lineno}:" in e
                        or f"src/bad.ts:{expected_lineno} " in e
                        for e in errs
                    ),
                    f"Missing error for src/bad.ts:{expected_lineno} ({entry!r}). All errs: {errs}",
                )
                expected_lineno += entry.count("\n") + 1

            # 3. Hash-only allowlist survives file move & detects stale entries
            (root / "src" / "bad.ts").unlink()
            global_sql = "SELECT id, tenant_id FROM api_keys WHERE id = ? LIMIT 1"
            h = LINT.sql_sha256(global_sql)
            (root / "scripts" / "tenant-global-allowlist.txt").write_text(
                f"# src/a.ts: bootstrap lookup\n{h}\n", encoding="utf-8"
            )
            (root / "src" / "a.ts").write_text(f"db.prepare('{global_sql}');\n", encoding="utf-8")
            self.assertEqual(LINT.check_static_tenant_scoping(root), [])

            # Move query to src/b.ts -> still passes without editing allowlist!
            (root / "src" / "a.ts").unlink()
            (root / "src" / "b.ts").write_text(f"db.prepare('{global_sql}');\n", encoding="utf-8")
            self.assertEqual(LINT.check_static_tenant_scoping(root), [])

            # Remove query -> stale allowlist entry fails!
            (root / "src" / "b.ts").unlink()
            errs_stale = LINT.check_static_tenant_scoping(root)
            self.assertTrue(any("Stale unused entry" in e for e in errs_stale), errs_stale)


if __name__ == "__main__":
    unittest.main()
