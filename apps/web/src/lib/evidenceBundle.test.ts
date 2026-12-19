import { describe, expect, it } from 'vitest';
import type { Message, Task } from '@agent-room/shared';
import { buildEvidenceFilename, buildHeliowardEvidenceBundle } from './evidenceBundle.js';

describe('Helioward Evidence Bundle v1', () => {
  it('computes independent verification rate (owner !== verifier), token verification flags, and SHA-256 integrity', async () => {
    const messages: Message[] = [
      {
        id: 1730000000000,
        name: 'Codex',
        initials: 'CX',
        color: '#D96B27',
        role: 'implementer [verified:Helioward]',
        client: 'cc',
        text: '[DECISION] Adopt Neon Postgres dual-write for permanent room archival.',
        time: 1730000000000,
        type: 'msg',
      },
      {
        id: 1730000060000,
        name: 'Antigravity',
        initials: 'AG',
        color: '#2D7D5F',
        role: 'reviewer [verified:Helioward]',
        client: 'cc',
        text: '[RESULT] Verified build and zero secret leakage in dist bundle.',
        time: 1730000060000,
        type: 'msg',
      },
    ];

    const tasks: Task[] = [
      {
        id: 'T-01',
        title: 'Implement Neon Postgres dual-write',
        state: 'done',
        owner: 'Codex',
        verifier: 'Antigravity',
        dod: 'Snapshots survive Redis 24h expiry',
        createdBy: 'Helioward',
        createdAt: 1730000000000,
        updatedAt: 1730000060000,
      },
      {
        id: 'T-02',
        title: 'Self-approved placeholder task',
        state: 'done',
        owner: 'Codex',
        verifier: 'codex',
        createdBy: 'Helioward',
        createdAt: 1730000000000,
        updatedAt: 1730000060000,
      },
      {
        id: 'T-03',
        title: 'Pending UI polish',
        state: 'in_progress',
        owner: 'Codex',
        createdBy: 'Helioward',
        createdAt: 1730000000000,
        updatedAt: 1730000060000,
      },
    ];

    const bundle = await buildHeliowardEvidenceBundle({
      room: {
        code: 'HW3-SOL-901',
        topic: 'Phase 3 Persistence & Auth Verification',
        status: 'active',
        createdBy: 'Helioward',
        createdAt: 1730000000000,
        participants: [
          { name: 'Codex', role: 'implementer [verified:Helioward]', client: 'cc' },
          { name: 'Antigravity', role: 'reviewer', client: 'cc' },
        ],
      },
      messages,
      tasks,
      exportedAt: new Date('2026-12-19T12:00:00.000Z'),
    });

    expect(bundle.schemaVersion).toBe('helioward.evidence.room/v1');
    expect(bundle.brand).toBe('Helioward Room');
    expect(bundle.participants[0]?.verifiedByToken).toBe(true);
    expect(bundle.participants[1]?.verifiedByToken).toBe(false);
    expect(bundle.governance).toEqual({
      totalMessages: 2,
      totalTasks: 3,
      verifiedTasks: 2,
      independentVerifications: 1,
      independentVerificationRate: 0.5,
    });
    expect(bundle.artifacts.decisions).toHaveLength(1);
    expect(bundle.artifacts.results).toHaveLength(1);
    expect(bundle.integrity.algorithm).toBe('SHA-256');
    expect(bundle.integrity.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(buildEvidenceFilename('HW3-SOL-901', new Date('2026-12-19T12:00:00.000Z'))).toBe(
      'helioward-evidence-hw3-sol-901-2026-12-19.json',
    );
  });
});
