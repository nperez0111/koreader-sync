import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authenticate,
  getProgress,
  listDocuments,
  openDatabase,
  registerUser,
  updateProgress,
} from "../src/index";

const salt = "test-salt";
const reader = { username: "reader", password: "passphrase" };
const position = {
  document: "book one",
  progress: "/body/p[1]",
  percentage: 0,
  device: "reader",
  device_id: "device-1",
};
const metadata = {
  filename: "book.epub",
  title: "Book One",
  authors: "A. Writer",
};

let db: Database;

beforeEach(() => {
  db = openDatabase(":memory:");
});

afterEach(() => db.close());

describe("accounts", () => {
  test("duplicate registration leaves the original password intact", async () => {
    expect(await registerUser(db, reader, salt, false)).toBe(true);
    const duplicate = { ...reader, password: "different" };
    expect(await registerUser(db, duplicate, salt, false)).toBe(false);
    const id = await authenticate(db, reader.username, reader.password, salt);
    expect(id).toBe(1);
  });

  test("rejects missing credentials, unknown users, wrong passwords and salts", async () => {
    await registerUser(db, reader, salt, false);
    for (const [username, password, key] of [
      [null, reader.password, salt],
      [reader.username, null, salt],
      ["unknown", reader.password, salt],
      [reader.username, "wrong", salt],
      [reader.username, reader.password, "different"],
    ] as const) {
      await expect(authenticate(db, username, password, key)).rejects.toMatchObject({
        status: 401,
      });
    }
  });

  test("rejects missing, invalid and oversized fields", async () => {
    for (const field of ["username", "password"]) {
      for (const value of [undefined, "", 42, "a".repeat(256)]) {
        const invalid = { ...reader, [field]: value };
        await expect(registerUser(db, invalid, salt, false)).rejects.toMatchObject({
          status: 400,
        });
      }
    }
  });

  test("closing registration still allows existing readers to sign in", async () => {
    await registerUser(db, reader, salt, false);
    const other = { ...reader, username: "other" };
    await expect(registerUser(db, other, salt, true)).rejects.toMatchObject({
      status: 403,
    });
    expect(await authenticate(db, reader.username, reader.password, salt)).toBe(1);
  });
});

describe("reading progress", () => {
  beforeEach(() => {
    db.run("INSERT INTO users (username, password) VALUES ('one', 'x'), ('two', 'y')");
  });

  test("missing books and invalid updates leave the library empty", () => {
    expect(getProgress(db, 1, position.document)).toBeNull();
    for (const field of Object.keys(position)) {
      expect(() => updateProgress(db, 1, { ...position, [field]: undefined }))
        .toThrow("Missing required fields");
    }
    expect(listDocuments(db, 1)).toEqual([]);
  });

  test("zero is a valid percentage and metadata is optional", () => {
    updateProgress(db, 1, position);
    expect(listDocuments(db, 1)).toEqual([{
      ...position,
      filename: null,
      title: null,
      authors: null,
      timestamp: expect.any(Number),
    }]);
  });

  test("updates preserve omitted metadata and replace only supplied fields", () => {
    updateProgress(db, 1, { ...position, metadata });
    const updated = { ...position, progress: "/body/p[2]", percentage: 0.25 };
    updateProgress(db, 1, updated);
    expect(getProgress(db, 1, position.document)).toEqual({
      ...updated,
      timestamp: expect.any(Number),
    });
    expect(listDocuments(db, 1)).toMatchObject([{ ...updated, ...metadata }]);

    updateProgress(db, 1, { ...updated, metadata: { title: "Revised" } });
    expect(listDocuments(db, 1)).toMatchObject([
      { ...updated, ...metadata, title: "Revised" },
    ]);
  });

  test("an offline device cannot roll back a book, even from the first page", () => {
    updateProgress(db, 1, position);
    const ahead = { ...position, device_id: "device-2", progress: "/body/p[80]", percentage: 0.8 };
    updateProgress(db, 1, { ...ahead, metadata });
    db.run("UPDATE progress SET timestamp = 123");

    for (const percentage of [0.79, 0.01, 0]) {
      updateProgress(db, 1, { ...position, percentage, metadata: { title: "Old" } });
    }
    expect(listDocuments(db, 1)).toEqual([{ ...ahead, ...metadata, timestamp: 123 }]);
  });

  test("a device can catch up at the same percentage and then restart the book", () => {
    const end = { ...position, progress: "/body/p[99]", percentage: 1 };
    updateProgress(db, 1, { ...end, device_id: "device-2" });
    updateProgress(db, 1, end);
    expect(getProgress(db, 1, position.document)).toMatchObject(end);
    updateProgress(db, 1, position);
    expect(getProgress(db, 1, position.document)).toMatchObject(position);
  });

  test("invalid percentages cannot lock out other devices", () => {
    for (const percentage of [-1, 1.01, NaN, Infinity]) {
      expect(() => updateProgress(db, 1, { ...position, percentage })).toThrow("Percentage");
    }
    expect(listDocuments(db, 1)).toEqual([]);
  });

  test("readers keep independent positions for the same document", () => {
    updateProgress(db, 1, position);
    expect(getProgress(db, 2, position.document)).toBeNull();
    expect(listDocuments(db, 2)).toEqual([]);
    updateProgress(db, 2, { ...position, percentage: 0.75 });
    expect(getProgress(db, 1, position.document)).toMatchObject({ percentage: 0 });
    expect(getProgress(db, 2, position.document)).toMatchObject({ percentage: 0.75 });
  });
});

test("reopening a legacy database preserves accounts and lists newest books first", async () => {
  const directory = mkdtempSync(join(tmpdir(), "koreader-sync-"));
  const path = join(directory, "legacy.db");
  try {
    const legacy = new Database(path, { create: true });
    try {
      legacy.run(`CREATE TABLE progress (
        user_id INTEGER, document TEXT, progress TEXT, percentage REAL,
        device TEXT, device_id TEXT, timestamp INTEGER, UNIQUE(user_id, document)
      )`);
      legacy.run("CREATE INDEX idx_progress_user_id ON progress(user_id)");
      legacy.run("CREATE INDEX idx_progress_document ON progress(document)");
      legacy.run("INSERT INTO progress VALUES (1, 'old', '1', 0, 'a', 'b', 1)");
      legacy.run("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT UNIQUE, password TEXT)");
      await registerUser(legacy, reader, salt, false);
    } finally {
      legacy.close();
    }

    const migrated = openDatabase(path);
    try {
      const id = await authenticate(migrated, reader.username, reader.password, salt);
      updateProgress(migrated, id, { ...position, metadata });
      expect(listDocuments(migrated, id)).toMatchObject([
        { ...position, ...metadata },
        { document: "old", title: null, timestamp: 1 },
      ]);
      const indexes = migrated.query(
        "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='progress' AND sql IS NOT NULL"
      ).all();
      expect(indexes).toEqual([{ name: "idx_progress_user_timestamp" }]);
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
