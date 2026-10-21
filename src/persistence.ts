import type { Pool } from 'pg';
import { PgAssistantRepository, type AssistantRepository } from './assistant/repository.js';
import { PgAssistantHistoryRepository, type AssistantHistoryRepository } from './assistant/history.js';
import { PgMaterialRequestRepository, type MaterialRequestRepository } from './materials.repository.js';
import {
  PgJobStateRepository,
  type JobStateRepository,
} from './job-state.repository.js';
import {
  PgMessageRepository,
  type MessageRepository,
} from './messages.repository.js';
import {
  PgMemberRepository,
  type MemberRepository,
} from './members.repository.js';
import {
  PgMemberSourceRepository,
  type MemberSourceRepository,
} from './member-source.repository.js';
import {
  PgRequestRepository,
  type RequestRepository,
} from './request.repository.js';
import {
  PgScheduledPublicationRepository,
  type ScheduledPublicationRepository,
} from './scheduled-publication.repository.js';
import {
  PgDigestSourceRepository,
  type DigestSourceRepository,
} from './digest-source.repository.js';

export interface CorePersistence {
  assistant?: AssistantRepository;
  assistantHistory?: AssistantHistoryRepository;
  materials?: MaterialRequestRepository;
  jobs: JobStateRepository;
  messages: MessageRepository;
  publications: ScheduledPublicationRepository;
}

export interface Persistence extends CorePersistence {
  digestSource: DigestSourceRepository;
  members: MemberRepository;
  memberSource: MemberSourceRepository;
  requests: RequestRepository;
}

export function createPersistence(pool: Pool): Persistence {
  return {
    assistant: new PgAssistantRepository(pool),
    assistantHistory: new PgAssistantHistoryRepository(pool),
    materials: new PgMaterialRequestRepository(pool),
    jobs: new PgJobStateRepository(pool),
    messages: new PgMessageRepository(pool),
    publications: new PgScheduledPublicationRepository(pool),
    digestSource: new PgDigestSourceRepository(pool),
    members: new PgMemberRepository(pool),
    memberSource: new PgMemberSourceRepository(pool),
    requests: new PgRequestRepository(pool),
  };
}

export const createCorePersistence = createPersistence;
