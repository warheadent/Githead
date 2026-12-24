import { describe, expect, it } from "vite-plus/test";
import { normalizeColumnLayout, type ColumnDefinition } from "./columnLayout";

const columns = [
  { id: "name", label: "Name", defaultWidth: 200, minWidth: 100 },
  { id: "date", label: "Date", defaultWidth: 120, minWidth: 80 },
  { id: "author", label: "Author", defaultWidth: 140, minWidth: 90, defaultVisible: false }
] as const satisfies readonly ColumnDefinition<string>[];

describe("column layout", () => {
  it("keeps valid saved values and restores missing columns", () => {
    expect(normalizeColumnLayout({ version: 1, order: ["date", "removed"], widths: { date: 140, name: 20 } }, columns)).toEqual({
      order: ["date", "name", "author"],
      widths: { name: 100, date: 140, author: 140 },
      visibility: { name: true, date: true, author: false }
    });
  });

  it("restores saved visibility and uses defaults for new columns", () => {
    expect(normalizeColumnLayout({
      version: 2,
      order: ["name", "date"],
      widths: { name: 220, date: 120 },
      visibility: { name: true, date: false }
    }, columns)).toEqual({
      order: ["name", "date", "author"],
      widths: { name: 220, date: 120, author: 140 },
      visibility: { name: true, date: false, author: false }
    });
  });

  it("restores a default-visible column when saved visibility hides every column", () => {
    expect(normalizeColumnLayout({
      version: 2,
      order: ["date", "name", "author"],
      widths: {},
      visibility: { name: false, date: false, author: false }
    }, columns).visibility).toEqual({ name: true, date: false, author: false });
  });

  it("uses the default visibility when the saved one is older than the column's version", () => {
    const versionedColumns = [
      { id: "name", label: "Name", defaultWidth: 200, minWidth: 100 },
      { id: "references", label: "References", defaultWidth: 120, minWidth: 80, visibilitySinceVersion: 3 }
    ] as const satisfies readonly ColumnDefinition<string>[];
    const saved = { visibility: { name: true, references: false } };

    expect(normalizeColumnLayout({ version: 2, ...saved }, versionedColumns).visibility).toEqual({ name: true, references: true });
    expect(normalizeColumnLayout({ version: 3, ...saved }, versionedColumns).visibility).toEqual({ name: true, references: false });
  });

  it("never clamps a column below its dynamic minimum width", () => {
    const wideColumns = [
      { id: "wide", label: "Wide", defaultWidth: 1_100, minWidth: 1_000 }
    ] as const satisfies readonly ColumnDefinition<string>[];

    expect(normalizeColumnLayout({ version: 2, order: ["wide"], widths: { wide: 1_100 } }, wideColumns).widths).toEqual({
      wide: 1_000
    });
  });
});
