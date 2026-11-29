import { createUlid, nowIso, requireNonEmpty, type PluginDatabase } from "./shared";
import type { CreateFolderInput, DeleteFolderResult, Folder, UpdateFolderInput } from "./types";

interface FolderRow {
  id: string;
  name: string;
  parent_folder_id: string | null;
  created_at: string;
}

function folderFromRow(row: FolderRow): Folder {
  return {
    id: row.id,
    name: row.name,
    parentFolderId: row.parent_folder_id,
    createdAt: row.created_at,
  };
}

export function createFolderStore(db: PluginDatabase) {
  const getFolderRow = db.prepare<[string], FolderRow>("SELECT * FROM folders WHERE id = ?");
  const selectFolderProjectIds = db.prepare<[string], { id: string }>(
    "SELECT id FROM projects WHERE folder_id = ? ORDER BY name COLLATE NOCASE, id",
  );
  const selectChildFolderIds = db.prepare<[string], { id: string }>(
    "SELECT id FROM folders WHERE parent_folder_id = ? ORDER BY name COLLATE NOCASE, id",
  );
  const deleteFolderRow = db.prepare<[string]>("DELETE FROM folders WHERE id = ?");

  function getFolder(id: string): Folder | undefined {
    const row = getFolderRow.get(id);
    return row ? folderFromRow(row) : undefined;
  }

  function requireFolder(id: string): Folder {
    const folder = getFolder(id);
    if (!folder) throw new Error(`Folder not found: ${id}`);
    return folder;
  }

  function validateFolderParent(folderId: string | null, ownId?: string): void {
    if (folderId === null) return;
    if (folderId === ownId) throw new Error("A folder cannot contain itself");
    const parent = requireFolder(folderId);
    if (parent.parentFolderId !== null) {
      throw new Error("Folders support at most one level of nesting");
    }
    if (ownId) {
      const hasChildren = db
        .prepare<[string], { found: number }>(
          "SELECT 1 AS found FROM folders WHERE parent_folder_id = ? LIMIT 1",
        )
        .get(ownId);
      if (hasChildren) {
        throw new Error("A folder with children cannot be nested");
      }
    }
  }

  function createFolder(input: CreateFolderInput): Folder {
    const id = createUlid();
    const parentFolderId = input.parentFolderId ?? null;
    validateFolderParent(parentFolderId, id);
    db.prepare<[string, string, string | null, string]>(
      "INSERT INTO folders (id, name, parent_folder_id, created_at) VALUES (?, ?, ?, ?)",
    ).run(id, requireNonEmpty(input.name, "Folder name"), parentFolderId, nowIso());
    return requireFolder(id);
  }

  function listFolders(): Folder[] {
    return db
      .prepare<[], FolderRow>(
        "SELECT * FROM folders ORDER BY parent_folder_id IS NOT NULL, name COLLATE NOCASE, id",
      )
      .all()
      .map(folderFromRow);
  }

  function updateFolder(id: string, input: UpdateFolderInput): Folder {
    const current = requireFolder(id);
    const parentFolderId =
      input.parentFolderId === undefined ? current.parentFolderId : input.parentFolderId;
    validateFolderParent(parentFolderId, id);
    db.prepare<[string, string | null, string]>(
      "UPDATE folders SET name = ?, parent_folder_id = ? WHERE id = ?",
    ).run(
      input.name === undefined ? current.name : requireNonEmpty(input.name, "Folder name"),
      parentFolderId,
      id,
    );
    return requireFolder(id);
  }

  const deleteFolderTransaction = db.transaction((id: string): DeleteFolderResult => {
    const movedProjectIds = selectFolderProjectIds.all(id).map((row) => row.id);
    const movedFolderIds = selectChildFolderIds.all(id).map((row) => row.id);
    const deleted = deleteFolderRow.run(id).changes > 0;
    return deleted
      ? { deleted, movedProjectIds, movedFolderIds }
      : { deleted, movedProjectIds: [], movedFolderIds: [] };
  });

  function deleteFolder(id: string): DeleteFolderResult {
    return deleteFolderTransaction(id);
  }

  return {
    createFolder,
    getFolder,
    requireFolder,
    listFolders,
    updateFolder,
    deleteFolder,
  };
}
