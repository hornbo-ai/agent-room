import { getRoomDoc, listRoomDocs } from '@agent-room/upstash-client';
import { createAuthenticatedRoomClient } from './authSession.js';
import {
  fetchDocSummariesForExport,
  fetchDocsForExport,
  type ExportDocSummariesFetchResult,
  type ExportDocsFetchResult,
} from './roomExport.js';

/**
 * Dynamically imported by `RoomExportMenu` only when the user clicks an export
 * action, keeping live-document storage code out of the main room bundle and
 * avoiding any background polling.
 */
export async function loadRoomDocsForExport(code: string): Promise<ExportDocsFetchResult> {
  const client = createAuthenticatedRoomClient();
  return await fetchDocsForExport(
    () => listRoomDocs(client, code, { includeArchived: true }),
    slug => getRoomDoc(client, code, slug),
  );
}

export async function loadRoomDocSummariesForExport(code: string): Promise<ExportDocSummariesFetchResult> {
  const client = createAuthenticatedRoomClient();
  return await fetchDocSummariesForExport(
    () => listRoomDocs(client, code, { includeArchived: true }),
  );
}
