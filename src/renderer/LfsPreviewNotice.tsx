import type { ReactNode } from "react";
import { Download, Loader2, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatBytes } from "./analyticsFormat";

export function LfsPreviewNotice({ kind, byteLength, needsRepair = false, downloading, onDownload }: {
  kind: "image" | "video";
  byteLength?: number;
  needsRepair?: boolean;
  downloading: boolean;
  onDownload: () => void;
}): ReactNode {
  return (
    <div className="dialog-notice image-diff-notice" data-tone="warning">
      <TriangleAlert aria-hidden="true" />
      <div className="image-diff-notice-body">
        <span>
          {needsRepair ? `The Git LFS copy of this ${kind} on this device is damaged.` : `This Git LFS ${kind} has not been downloaded to this device.`}
          {byteLength !== undefined ? ` (${formatBytes(byteLength)})` : null}
        </span>
        <Button type="button" variant="outline" size="xs" disabled={downloading} onClick={onDownload}
          aria-label={needsRepair ? `Retry corrupt Git LFS ${kind} preview` : `Download missing Git LFS ${kind} preview`}>
          {downloading ? <Loader2 className="animate-spin" /> : <Download />}
          {downloading ? "Downloading..." : needsRepair ? "Retry preview" : "Download preview"}
        </Button>
      </div>
    </div>
  );
}
