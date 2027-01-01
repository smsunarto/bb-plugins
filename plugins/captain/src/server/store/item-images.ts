import { activeThread, sqlOps, type Database } from "./sql.ts";

/** One image a Captain placed in an item's text. Its bytes are a file named by `id`. */
export type ItemImageRow = {
  captainId: string;
  /** The SHA-256 of its bytes. */
  id: string;
  mime: string;
  size: number;
  /** Why the user's browser last failed to show it. */
  error: string | null;
};

export function itemImageTables(db: Database) {
  const { run, get, all, owner } = sqlOps(db);
  const columns = `${activeThread("item_images")} AS captainId, id, mime, size, error`;
  return {
    putItemImage: (image: Omit<ItemImageRow, "error">, at: number) => {
      run(
        `INSERT INTO item_images (captain_id, id, mime, size, stored_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (captain_id, id) DO UPDATE SET stored_at = excluded.stored_at`,
        [owner(image.captainId), image.id, image.mime, image.size, at],
      );
    },
    itemImage: (captainId: string, id: string) =>
      get<ItemImageRow>(`SELECT ${columns} FROM item_images WHERE captain_id = ? AND id = ?`, [
        owner(captainId),
        id,
      ]),
    failedItemImages: (captainId: string) =>
      all<ItemImageRow & { error: string }>(
        `SELECT ${columns} FROM item_images WHERE captain_id = ? AND error IS NOT NULL`,
        [owner(captainId)],
      ),
    setItemImageError: (captainId: string, id: string, error: string | null): boolean =>
      run("UPDATE item_images SET error = ? WHERE captain_id = ? AND id = ? AND error IS NOT ?", [
        error,
        owner(captainId),
        id,
        error,
      ]).changes > 0,
    /** Each stored file, newest first. */
    itemImages: () =>
      all<{ id: string; size: number; storedAt: number }>(
        `SELECT id, size, MAX(stored_at) AS storedAt FROM item_images GROUP BY id
         ORDER BY storedAt DESC`,
      ),
    /** The text of every open question that shows an image. */
    openImageTexts: () =>
      all<{ detail: string }>(
        "SELECT detail FROM asks WHERE answer IS NULL AND instr(detail, 'captain-image:')",
      ).map(({ detail }) => detail),
    dropItemImage: (id: string) => {
      run("DELETE FROM item_images WHERE id = ?", [id]);
    },
  };
}
