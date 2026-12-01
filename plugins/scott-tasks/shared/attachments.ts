export const MAX_ATTACHMENT_SIZE_BYTES = 25 * 1024 * 1024;

const DOWNLOAD_PATH = "/api/v1/plugins/scott-tasks/http/attachments/download";

/**
 * An attachment's download URL. An image's URL carries its pixel size as `w` and `h`, which the
 * download route ignores, so markdown that embeds it lets the editor reserve the image's box.
 */
export function attachmentDownloadUrl(
  attachmentId: string,
  size?: { width: number; height: number },
): string {
  const url = `${DOWNLOAD_PATH}?attachmentId=${encodeURIComponent(attachmentId)}`;
  return size ? `${url}&w=${size.width}&h=${size.height}` : url;
}

/** Download URLs in markdown that do not yet carry a size: the URL and the attachment id. */
const UNSIZED_DOWNLOAD_URL = new RegExp(
  `${DOWNLOAD_PATH.replaceAll("/", "\\/")}\\?attachmentId=([0-9A-Za-z]+)(?![0-9A-Za-z]|&w=)`,
  "g",
);

/** The markdown with every unsized attachment URL given the size `sizeOf` knows for it. */
export function sizeAttachmentImages(
  markdown: string,
  sizeOf: (attachmentId: string) => { width: number; height: number } | undefined,
): string {
  if (!markdown.includes(DOWNLOAD_PATH)) return markdown;
  return markdown.replace(UNSIZED_DOWNLOAD_URL, (url, attachmentId: string) => {
    const size = sizeOf(attachmentId);
    return size ? attachmentDownloadUrl(attachmentId, size) : url;
  });
}

/** The pixel size an image URL carries in `w` and `h`, if it carries one. */
export function imageUrlSize(src: string): { width: number; height: number } | undefined {
  const query = src.indexOf("?");
  if (query < 0) return undefined;
  const params = new URLSearchParams(src.slice(query + 1).split("#", 1)[0]);
  const width = Number(params.get("w"));
  const height = Number(params.get("h"));
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0
    ? { width, height }
    : undefined;
}
