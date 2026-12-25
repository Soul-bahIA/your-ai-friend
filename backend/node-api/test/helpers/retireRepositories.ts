// Preuves et tests rejouables : retire les dépôts enregistrés d'un projet (base de dev ou de test seulement).
//
// L'index de code du dépôt est supprimé (code_files → symboles, références, dépendances ; code_index_state).
// Le journal des changements (soulbah.code_change_events) est en AJOUT SEUL et référence le dépôt en RESTRICT :
// un dépôt qui a un historique ne peut pas être supprimé — il est alors ARCHIVÉ (renommé, non autorisé : ni
// analysé, ni indexé, ni consulté), son historique intact. Les autres sont supprimés.
type Q = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };

export async function retireRepositories(q: Q, projectId: string, names?: string[]): Promise<{ deleted: number; archived: number }> {
  const repos = (
    await q.query(
      `SELECT r.id, r.name, EXISTS (SELECT 1 FROM soulbah.code_change_events e WHERE e.repository_id = r.id) AS has_history
       FROM soulbah.project_repositories r WHERE r.project_id = $1 AND r.authorized AND ($2::text[] IS NULL OR r.name = ANY($2::text[]))`,
      [projectId, names ?? null],
    )
  ).rows as { id: string; name: string; has_history: boolean }[];
  let deleted = 0;
  let archived = 0;
  for (const r of repos) {
    await q.query("DELETE FROM soulbah.code_files WHERE repository_id = $1", [r.id]);
    await q.query("DELETE FROM soulbah.code_index_state WHERE repository_id = $1", [r.id]);
    if (r.has_history) {
      await q.query(
        `UPDATE soulbah.project_repositories SET authorized = false, name = left(name, 150) || ' (archivé ' || to_char(now(), 'YYYY-MM-DD HH24:MI:SS.MS') || ')' WHERE id = $1`,
        [r.id],
      );
      archived += 1;
    } else {
      await q.query("DELETE FROM soulbah.project_repositories WHERE id = $1", [r.id]);
      deleted += 1;
    }
  }
  return { deleted, archived };
}
