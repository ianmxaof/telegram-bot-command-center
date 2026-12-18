import { CaptionSnippetLibraryManageButton } from "./CaptionSnippetLibrary";

/** Compact manage-only controls — pair with {@link TbccInsertMenu} for insertion. */
export function TbccInsertLibraryToolbar({ className }: { className?: string }) {
  return (
    <div className={`flex flex-wrap items-center gap-2 justify-end ${className ?? ""}`}>
      <CaptionSnippetLibraryManageButton />
    </div>
  );
}
