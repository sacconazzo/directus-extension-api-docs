import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { ZodTypeAny, ZodIssue } from 'zod';

export type ZodValidatorTargets = {
    params?: ZodTypeAny;
    query?: ZodTypeAny;
    body?: ZodTypeAny;
};

type Source = 'params' | 'query' | 'body';
const SOURCES: readonly Source[] = ['params', 'query', 'body'];

const formatIssues = (source: Source, issues: ZodIssue[]) =>
    issues.map(issue => ({
        path: ['', source, ...issue.path.map(String)].join('/'),
        message: issue.message,
        code: issue.code,
    }));

const MAX_ISSUES = 1000;

/**
 * `safeParse` that stops at MAX_ISSUES: Zod 3 has no limit (CVE-2023-54404).
 * `z.union` and `.catch()` keep their own list and may still succeed, so they
 * are not capped.
 */
function parse(schema: ZodTypeAny, data: unknown): { data?: unknown; issues?: ZodIssue[] } {
    if (!schema._parseSync) {
        // Not a Zod 3 schema.
        const result = schema.safeParse(data);
        return { data: result.data, issues: result.error?.issues };
    }
    const issues: ZodIssue[] = [];
    issues.push = (...items) => {
        for (const item of items) {
            if (issues.length >= MAX_ISSUES) throw issues;
            issues[issues.length] = item;
        }
        return issues.length;
    };
    try {
        const result = schema._parseSync({ data, path: [], parent: { common: { issues, async: false } } as never });
        return result.status === 'valid' ? { data: result.value } : { issues };
    } catch (err) {
        if (err === issues) return { issues };
        throw err;
    }
}

/**
 * Express middleware that runs Zod validation over `req.params`,
 * `req.query` and `req.body` (in that order). On the first failing slot it
 * responds with HTTP 400 and an envelope matching the shape produced by
 * `express-openapi-validator`, so existing API consumers don't need to
 * change. On success the parsed (and possibly coerced) value replaces the
 * original on the request, giving handlers a typed payload.
 */
export function zodValidator(targets: ZodValidatorTargets): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
        for (const source of SOURCES) {
            const schema = targets[source];
            if (!schema) continue;
            const { data, issues } = parse(schema, (req as unknown as Record<Source, unknown>)[source]);
            if (issues) {
                const errors = formatIssues(source, issues);
                const head = errors[0];
                res.status(400).json({
                    message: head ? `request/${source} ${head.message}` : `request/${source} validation failed`,
                    errors,
                });
                return;
            }
            (req as unknown as Record<Source, unknown>)[source] = data;
        }
        next();
    };
}
