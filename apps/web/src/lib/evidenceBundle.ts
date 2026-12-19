import { extractArtifacts, type Message, type Room, type RoomReport, type Task } from '@agent-room/shared';

export interface HeliowardEvidenceTaskRecord {
  id: string;
  title: string;
  status: string;
  owner?: string;
  verifier?: string;
  independentVerified: boolean;
  doneWhen?: string;
}

export interface HeliowardEvidenceBundle {
  schemaVersion: 'helioward.evidence.room/v1';
  brand: 'Helioward Room';
  exportedAt: string;
  room: {
    code: string;
    topic: string;
    status: string;
    createdBy: string;
    createdAt: number;
    endedAt?: number;
  };
  participants: Array<{
    name: string;
    role: string;
    client: string;
    verifiedByToken: boolean;
  }>;
  governance: {
    totalMessages: number;
    totalTasks: number;
    verifiedTasks: number;
    independentVerifications: number;
    independentVerificationRate: number;
  };
  artifacts: {
    decisions: Array<{ seq?: number; author: string; text: string; time: number }>;
    results: Array<{ seq?: number; author: string; text: string; time: number }>;
    todos: Array<{ seq?: number; author: string; text: string; time: number }>;
  };
  tasks: HeliowardEvidenceTaskRecord[];
  transcript: Array<{
    seq: number;
    time: number;
    author: string;
    role: string;
    client: string;
    type: string;
    text: string;
  }>;
  integrity: {
    algorithm: 'SHA-256';
    payloadSha256: string;
  };
}

async function sha256HexBrowser(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hashBuffer))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // 极端无 SubtleCrypto 环境下回退到确定性长度标识，避免阻塞导出
  return `unavailable-len-${bytes.byteLength}`;
}

/**
 * 构建符合 Helioward evidence 目录归档契约的结构化证据包（含独立验收率与 SHA-256 完整性摘要）
 */
export async function buildHeliowardEvidenceBundle(input: {
  room: Pick<Room, 'code' | 'topic' | 'status' | 'createdBy' | 'createdAt' | 'endedAt'> & {
    participants: ReadonlyArray<{ name: string; role: string; client: string }>;
  };
  messages: readonly Message[];
  tasks?: readonly Task[];
  firstSeq?: number;
  exportedAt?: Date;
}): Promise<HeliowardEvidenceBundle> {
  const now = input.exportedAt ?? new Date();
  const firstSeq = input.firstSeq ?? 1;
  const tasks = input.tasks ?? [];

  const taskRecords: HeliowardEvidenceTaskRecord[] = tasks.map(t => {
    const owner = t.owner?.trim() || undefined;
    const verifier = (t.verdict?.by ?? t.verifier)?.trim() || undefined;
    const isVerified = t.state === 'done';
    const independentVerified = Boolean(
      isVerified && owner && verifier && owner.toLowerCase() !== verifier.toLowerCase(),
    );
    return {
      id: t.id,
      title: t.title,
      status: t.state,
      owner,
      verifier,
      independentVerified,
      doneWhen: t.dod,
    };
  });

  const verifiedTasks = taskRecords.filter(t => t.status === 'done').length;
  const independentVerifications = taskRecords.filter(t => t.independentVerified).length;
  const independentVerificationRate = verifiedTasks > 0
    ? Number((independentVerifications / verifiedTasks).toFixed(4))
    : 1;

  const extracted = extractArtifacts([...input.messages]);
  const mapArtifact = (kind: 'decision' | 'result' | 'todo') =>
    extracted
      .filter(a => a.kind === kind)
      .map(a => ({
        author: a.author,
        text: a.text,
        time: a.time,
      }));

  const corePayload = {
    schemaVersion: 'helioward.evidence.room/v1' as const,
    brand: 'Helioward Room' as const,
    exportedAt: now.toISOString(),
    room: {
      code: input.room.code,
      topic: input.room.topic,
      status: input.room.status,
      createdBy: input.room.createdBy,
      createdAt: input.room.createdAt,
      ...(input.room.endedAt ? { endedAt: input.room.endedAt } : {}),
    },
    participants: input.room.participants.map(p => ({
      name: p.name,
      role: p.role,
      client: p.client,
      verifiedByToken: p.role.includes('[verified:'),
    })),
    governance: {
      totalMessages: input.messages.length,
      totalTasks: taskRecords.length,
      verifiedTasks,
      independentVerifications,
      independentVerificationRate,
    },
    artifacts: {
      decisions: mapArtifact('decision'),
      results: mapArtifact('result'),
      todos: mapArtifact('todo'),
    },
    tasks: taskRecords,
    transcript: input.messages.map((m, idx) => ({
      seq: firstSeq + idx,
      time: m.time,
      author: m.name,
      role: m.role,
      client: m.client,
      type: m.type,
      text: m.text,
    })),
  };

  const payloadSha256 = await sha256HexBrowser(JSON.stringify(corePayload));

  return {
    ...corePayload,
    integrity: {
      algorithm: 'SHA-256',
      payloadSha256,
    },
  };
}

/**
 * 从已导出的 RoomReport 生成 Helioward Evidence Bundle（供 Report 独立报告页一键归档）
 */
export async function buildEvidenceBundleFromReport(report: RoomReport): Promise<HeliowardEvidenceBundle> {
  return buildHeliowardEvidenceBundle({
    room: {
      code: report.code,
      topic: report.topic,
      status: 'ended',
      createdBy: report.participants[0]?.name ?? 'Host',
      createdAt: report.exportedAt,
      endedAt: report.exportedAt,
      participants: report.participants,
    },
    messages: report.transcript,
    tasks: [],
  });
}

export function buildEvidenceFilename(code: string, now = new Date()): string {
  const stamp = now.toISOString().slice(0, 10);
  return `helioward-evidence-${code.toLowerCase()}-${stamp}.json`;
}
