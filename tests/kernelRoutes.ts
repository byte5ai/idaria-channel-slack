/**
 * A stand-in for the idaria kernel's plugin route stack, in the kernel's
 * production order (middleware `index.ts`, `platform/pluginContext.ts`,
 * `pluginRouteRegistry.ts`, `pluginRawBodyMount.ts`, `publicPathMount.ts`):
 *
 *   register()   auth ≠ 'session' or body 'raw' only beneath a declared
 *                `permissions.public_paths` entry, else it throws
 *   request
 *     → raw-body mount     body:'raw' prefix? buffer ANY content type (512 KB),
 *                          set req.body and req.rawBody
 *     → express.json       the kernel's global parser (10 MB)
 *     → public-path mount  granted prefix? dispatch to that router, 404 if unhandled
 *     → session gate       anything else under /api without a session: 401
 *
 * The declarations are read from this repository's `manifest.yaml`, so a test
 * fails when the manifest and the registrations disagree.
 */
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { join } from 'node:path';

import express, { type NextFunction, type Request, type RequestHandler, type Response, type Router } from 'express';
import type { RouteRegisterOptions, RoutesAccessor } from '@idaria/plugin-api';

const RAW_BODY_LIMIT = '512kb';

/** `permissions.public_paths` of this plugin's manifest. */
export function declaredPublicPaths(): string[] {
  const manifest = readFileSync(join(process.cwd(), 'manifest.yaml'), 'utf8');
  const block = /^ {2}public_paths:\n((?: {4}- .*\n)+)/m.exec(manifest);
  if (!block?.[1]) return [];
  return [...block[1].matchAll(/- "([^"]+)"/g)].map((m) => m[1] ?? '');
}

function isUnder(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith('/') ? parent : `${parent}/`);
}

interface Registration {
  prefix: string;
  router: Router;
  options: RouteRegisterOptions;
  disposed: boolean;
}

export interface KernelRoutes {
  readonly routes: RoutesAccessor;
  readonly registrations: readonly Registration[];
  /** Build the app; `granted` = the prefixes the administrator consented to. */
  listen(granted: readonly string[]): Promise<{ base: string; close: () => void }>;
}

export function kernelRoutes(declared: readonly string[] = declaredPublicPaths()): KernelRoutes {
  const registrations: Registration[] = [];
  const routes: RoutesAccessor = {
    register(prefix, router, options = {}) {
      const auth = options.auth ?? 'session';
      if ((auth !== 'session' || options.body === 'raw') && !declared.some((d) => isUnder(prefix, d))) {
        throw new Error(`routes.register: ${prefix} is not covered by any permissions.public_paths declaration`);
      }
      const entry: Registration = { prefix, router: router as Router, options, disposed: false };
      registrations.push(entry);
      return () => {
        entry.disposed = true;
      };
    },
  };

  const live = (): Registration[] => registrations.filter((r) => !r.disposed);
  const longest = (path: string, pick: (r: Registration) => boolean): Registration | undefined =>
    live()
      .filter((r) => pick(r) && isUnder(path, r.prefix))
      .sort((a, b) => b.prefix.length - a.prefix.length)[0];

  const rawBodyMount: RequestHandler = (req, res, next) => {
    const owner = longest(req.path, () => true);
    if (owner?.options.body !== 'raw') {
      next();
      return;
    }
    express.raw({ type: () => true, limit: owner.options.bodyLimit ?? RAW_BODY_LIMIT })(req, res, (err?: unknown) => {
      if (err) {
        next(err);
        return;
      }
      if (Buffer.isBuffer(req.body)) (req as Request & { rawBody?: Buffer }).rawBody = req.body;
      next();
    });
  };

  const sessionGate: RequestHandler = (_req, res) => {
    res.status(401).json({ error: 'unauthorized' });
  };

  async function listen(granted: readonly string[]): Promise<{ base: string; close: () => void }> {
    const grantedSet = new Set(granted.filter((g) => declared.includes(g)));
    const publicPathMount = (req: Request, res: Response, next: NextFunction): void => {
      const grant = [...grantedSet].filter((g) => isUnder(req.path, g)).sort((a, b) => b.length - a.length)[0];
      if (!grant) {
        next();
        return;
      }
      const owner = longest(req.path, (r) => (r.options.auth ?? 'session') !== 'session');
      if (!owner) {
        res.status(404).json({ code: 'public_path.not_found' });
        return;
      }
      const sub = express();
      sub.use(owner.prefix, owner.router);
      sub(req, res, (err?: unknown) => {
        if (err) {
          next(err);
          return;
        }
        if (!res.headersSent) res.status(404).json({ code: 'public_path.not_found' });
      });
    };

    const app = express();
    app.use(rawBodyMount);
    app.use(express.json({ limit: '10mb' }));
    app.use(publicPathMount);
    app.use('/api', sessionGate);
    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address() as { port: number };
    return { base: `http://127.0.0.1:${String(port)}`, close: () => server.close() };
  }

  return { routes, registrations, listen };
}
