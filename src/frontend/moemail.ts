import { Router, Request, Response, NextFunction } from 'express';
import type { FrontendFormat } from './types.js';
import type { BackendAdapter } from '../adapters/base.js';
import { config } from '../config.js';
import type { CfParsedMail } from '../types/cloudflare.js';

interface MoemailGenerateRequestBody {
  name?: string;
  domain?: string;
  expiryTime?: number;
}

interface MoemailListQuery {
  cursor?: string;
  limit?: string;
}

interface MoemailMessageResponse {
  id: string;
  from_address?: string;
  to_address?: string;
  subject?: string;
  content?: string;
  html?: string;
  sent_at: number;
  received_at: number;
}

// Address to JWT mapping for Kiro compatibility
// Use file-based storage to persist across restarts
import * as fs from 'fs';
import * as path from 'path';

const MAPPING_FILE = path.join(process.cwd(), '.address-jwt-mapping.json');

class AddressJwtStore {
  private map: Map<string, string>;

  constructor() {
    this.map = new Map();
    this.load();
  }

  private load() {
    try {
      if (fs.existsSync(MAPPING_FILE)) {
        const data = fs.readFileSync(MAPPING_FILE, 'utf-8');
        const obj = JSON.parse(data);
        this.map = new Map(Object.entries(obj));
        console.log(`[AddressJwtStore] Loaded ${this.map.size} mappings from file`);
      }
    } catch (err) {
      console.error('[AddressJwtStore] Failed to load mappings:', err);
    }
  }

  private save() {
    try {
      const obj = Object.fromEntries(this.map);
      fs.writeFileSync(MAPPING_FILE, JSON.stringify(obj, null, 2));
    } catch (err) {
      console.error('[AddressJwtStore] Failed to save mappings:', err);
    }
  }

  set(address: string, jwt: string) {
    this.map.set(address, jwt);
    this.save();
  }

  get(address: string): string | undefined {
    return this.map.get(address);
  }
}

const addressJwtStore = new AddressJwtStore();

export class MoemailFormat implements FrontendFormat {
  readonly name = 'moemail';

  readonly routePrefix = '/moemail';

  createAuthMiddleware(): ((req: Request, res: Response, next: NextFunction) => void) | null {
    if (!config.moemailAuth) {
      return null;
    }

    return (req: Request, res: Response, next: NextFunction) => {
      const apiKey = req.header('X-API-Key');

      if (apiKey !== config.moemailAuth) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      next();
    };
  }

  registerRoutes(router: Router, adapter: BackendAdapter): void {
    // Kiro compatibility: config endpoint
    router.get('/api/config', async (req: Request, res: Response, next: NextFunction) => {
      try {
        const settings = await adapter.getOpenSettings();
        res.json({
          defaultRole: 'CIVILIAN',
          emailDomains: settings.domains?.join(',') || config.defaultDomain || '',
          adminContact: '',
          maxEmails: '10'
        });
      } catch (error) {
        next(error);
      }
    });

    // Kiro compatibility: create email
    router.post('/api/mail/create', async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { name, domain } = req.body;
        const emailName = name || Math.random().toString(36).substring(2, 10);
        const emailDomain = domain || config.defaultDomain || '';
        if (!emailDomain) {
          res.status(400).json({ error: 'No domain specified' });
          return;
        }
        const created = await adapter.createAddress(emailName, emailDomain);
        console.log(`[Kiro] Created email: ${created.address}, JWT: ${created.jwt.substring(0, 20)}...`);
        addressJwtStore.set(created.address, created.jwt);
        res.json({ id: created.jwt, email: created.address });
      } catch (error) {
        next(error);
      }
    });

    // Kiro compatibility: get messages by address
    router.get('/api/mail/messages', async (req: Request, res: Response, next: NextFunction) => {
      try {
        const address = req.query.address as string;
        if (!address) {
          res.status(400).json({ error: 'Missing address parameter' });
          return;
        }
        const jwt = addressJwtStore.get(address);
        console.log(`[Kiro] Query messages for ${address}, JWT found: ${!!jwt}`);
        if (!jwt) {
          console.log(`[Kiro] No JWT mapping found, returning empty array`);
          res.json([]);
          return;
        }
        try {
          const result = await adapter.listParsedMails(jwt, 20, 0);
          console.log(`[Kiro] Backend returned ${result.results.length} messages`);
          const messages = result.results.map(mapParsedMailToMoemailMessage);
          res.json(messages);
        } catch (err: any) {
          console.log(`[Kiro] Backend error: ${err?.statusCode} - ${err?.message}`);
          if (err?.statusCode === 404) {
            // Try raw mails API as fallback
            try {
              console.log(`[Kiro] Trying raw mails API as fallback...`);
              const rawResult = await adapter.listMails(jwt, 20, 0);
              console.log(`[Kiro] Raw mails API returned ${rawResult.results.length} messages`);
              // Convert raw mails to parsed format
              const messages = rawResult.results.map((mail: any) => {
                // Extract text from raw email content
                let content = mail.raw || '';
                let subject = '';

                // Try to extract subject from raw email headers
                const subjectMatch = content.match(/^Subject:\s*(.+?)$/m);
                if (subjectMatch) {
                  subject = subjectMatch[1].trim();
                }

                // Remove headers and get body content
                const bodyStart = content.indexOf('\r\n\r\n');
                if (bodyStart > 0) {
                  content = content.substring(bodyStart + 4);
                }

                console.log(`[Kiro] Mail ${mail.id}: subject="${subject}", content length=${content.length}`);

                return {
                  id: String(mail.id),
                  from_address: mail.source,
                  to_address: mail.address,
                  subject: subject,
                  content: content,
                  html: content,
                  sent_at: Date.parse(mail.created_at) || Date.now(),
                  received_at: Date.parse(mail.created_at) || Date.now()
                };
              });
              res.json(messages);
              return;
            } catch (rawErr: any) {
              console.log(`[Kiro] Raw mails API also failed: ${rawErr?.statusCode}`);
            }
            console.log(`[Kiro] Both APIs failed, returning empty array`);
            res.json([]);
            return;
          }
          throw err;
        }
      } catch (error) {
        next(error);
      }
    });

    router.post('/api/emails/generate', async (req: Request<{}, { id: string; email: string }, MoemailGenerateRequestBody>, res: Response, next: NextFunction) => {
      try {
        const { name, domain } = req.body;

        if (!name || !domain) {
          res.status(400).json({ error: 'Missing required fields: name, domain' });
          return;
        }

        const created = await adapter.createAddress(name, domain);
        res.json({
          id: created.jwt,
          email: created.address,
        });
      } catch (error) {
        next(error);
      }
    });

    router.get('/api/emails/:emailId', async (req: Request<{ emailId: string }, { messages: MoemailMessageResponse[]; nextCursor?: string; total: number }, undefined, MoemailListQuery>, res: Response, next: NextFunction) => {
      try {
        const jwt = req.params.emailId;
        const offset = parseCursor(req.query.cursor);
        const limit = parseLimit(req.query.limit);
        const result = await adapter.listParsedMails(jwt, limit, offset);
        const messages = result.results.map(mapParsedMailToMoemailMessage);
        const nextOffset = offset + messages.length;
        const nextCursor = nextOffset < result.count ? String(nextOffset) : undefined;

        res.json({
          messages,
          nextCursor,
          total: result.count,
        });
      } catch (error) {
        next(error);
      }
    });

    router.get('/api/emails/:emailId/:messageId', async (req: Request<{ emailId: string; messageId: string }, { message: MoemailMessageResponse }, undefined, Record<string, string>>, res: Response, next: NextFunction) => {
      try {
        const jwt = req.params.emailId;
        const message = await adapter.getParsedMail(jwt, req.params.messageId);

        if (!message) {
          res.status(404).json({ error: 'Message not found' });
          return;
        }

        res.json({
          message: mapParsedMailToMoemailMessage(message),
        });
      } catch (error) {
        next(error);
      }
    });

    router.delete('/api/emails/:emailId', async (req: Request<{ emailId: string }>, res: Response, next: NextFunction) => {
      try {
        const jwt = req.params.emailId;
        await adapter.deleteAddress(jwt);
        res.json({ success: true });
      } catch (error) {
        next(error);
      }
    });

    router.delete('/api/emails/:emailId/:messageId', async (req: Request<{ emailId: string; messageId: string }>, res: Response, next: NextFunction) => {
      try {
        const jwt = req.params.emailId;
        await adapter.deleteMail(jwt, req.params.messageId);
        res.json({ success: true });
      } catch (error) {
        next(error);
      }
    });
  }
}

function mapParsedMailToMoemailMessage(mail: CfParsedMail): MoemailMessageResponse {
  const timestamp = toTimestamp(mail.created_at);

  return {
    id: String(mail.id),
    from_address: mail.from ?? mail.source,
    to_address: mail.to ?? mail.address,
    subject: mail.subject,
    content: mail.text,
    html: mail.html,
    sent_at: timestamp,
    received_at: timestamp,
  };
}

function toTimestamp(value: string): number {
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? Date.now() : timestamp;
}

function parseCursor(cursor?: string): number {
  if (!cursor) {
    return 0;
  }

  const parsed = Number.parseInt(cursor, 10);
  if (Number.isNaN(parsed) || parsed < 0) {
    return 0;
  }

  return parsed;
}

function parseLimit(limit?: string): number {
  if (!limit) {
    return 20;
  }

  const parsed = Number.parseInt(limit, 10);
  if (Number.isNaN(parsed) || parsed <= 0) {
    return 20;
  }

  return parsed;
}
