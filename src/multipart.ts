export interface MultipartFile {
  fieldName: string;
  fileName: string;
  contentType: string;
  data: Buffer;
}

export interface MultipartResult {
  fields: Record<string, string>;
  files: MultipartFile[];
}

/**
 * Parses `multipart/form-data` buffers (used by PWA Web Share Target `/share-target`)
 * without requiring third-party packages.
 */
export function parseMultipartFormData(body: Buffer, contentTypeHeader: string): MultipartResult {
  const boundaryMatch = contentTypeHeader.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!boundaryMatch) {
    throw new Error("Missing multipart boundary.");
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const boundaryBuf = Buffer.from(`--${boundary}`, "utf8");
  const fields: Record<string, string> = {};
  const files: MultipartFile[] = [];

  let pos = body.indexOf(boundaryBuf);
  while (pos !== -1) {
    const partStart = pos + boundaryBuf.length;
    // Check closing boundary "--"
    if (body.subarray(partStart, partStart + 2).toString("utf8") === "--") break;

    const headerStart =
      body.subarray(partStart, partStart + 2).toString("utf8") === "\r\n" ? partStart + 2 : partStart;
    const headerEnd = body.indexOf(Buffer.from("\r\n\r\n", "utf8"), headerStart);
    if (headerEnd === -1) break;

    const headerText = body.subarray(headerStart, headerEnd).toString("utf8");
    const contentStart = headerEnd + 4;
    const nextBoundary = body.indexOf(boundaryBuf, contentStart);
    if (nextBoundary === -1) break;

    // Strip trailing \r\n before next boundary
    let contentEnd = nextBoundary;
    if (contentEnd >= 2 && body.subarray(contentEnd - 2, contentEnd).toString("utf8") === "\r\n") {
      contentEnd -= 2;
    }
    const data = body.subarray(contentStart, contentEnd);

    const nameMatch = headerText.match(/name="([^"]+)"/i);
    const fileMatch = headerText.match(/filename="([^"]*)"/i);
    const ctMatch = headerText.match(/Content-Type:\s*([^\r\n]+)/i);

    const fieldName = nameMatch ? nameMatch[1] : "file";
    if (fileMatch && fileMatch[1]) {
      files.push({
        fieldName,
        fileName: fileMatch[1],
        contentType: ctMatch ? ctMatch[1].trim() : "application/octet-stream",
        data,
      });
    } else {
      fields[fieldName] = data.toString("utf8");
    }

    pos = nextBoundary;
  }

  return { fields, files };
}
