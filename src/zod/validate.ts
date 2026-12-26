import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { ZodCatch, ZodUnion } from 'zod';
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
const MAX_NESTED_ISSUES = 10 * MAX_ISSUES;

type ParseInput = Parameters<ZodTypeAny['_parse']>[0];
/** `nested` is ours: the budget shared by the lists of a single `parse()`. */
type Common = ParseInput['parent']['common'] & { nested?: { left: number } };

/** Drops the issues over budget, but keeps one per list: Zod needs it to report the failure. */
function limitNested(input: ParseInput): ParseInput {
    const { issues, nested } = input.parent.common as Common;
    if (nested) {
        issues.push = (...items) => {
            for (const item of items) {
                if (!issues.length || nested.left > 0) {
                    issues[issues.length] = item;
                    nested.left--;
                }
            }
            return issues.length;
        };
    }
    return input;
}

/**
 * `z.union` and `.catch()` collect the issues of their inner schemas in lists
 * of their own and may still succeed, so those lists are trimmed instead of
 * stopping the parse. Zod has no hook for it, hence the prototype patch: it is
 * inert unless the parse was started by `parse()` below.
 */
function patchNested<Def>(prototype: { _parse: ZodTypeAny['_parse'] }, limitDef: (def: Def) => Def) {
    const original = prototype._parse;
    const limited = new WeakMap<ZodTypeAny, ZodTypeAny>();
    prototype._parse = function (this: ZodTypeAny, input) {
        const { nested } = input.parent.common as Common;
        if (!nested) return original.call(this, input);
        let schema = limited.get(this);
        if (!schema) {
            schema = Object.create(this, { _def: { value: limitDef(this._def) } }) as ZodTypeAny;
            limited.set(this, schema);
        }
        const { left } = nested;
        const result = original.call(schema, input);
        // The lists are kept only by a failed union, inside its own issue.
        if ((result as { status: string }).status !== 'aborted') nested.left = left;
        return result;
    };
}

patchNested<{ options: ZodTypeAny[] }>(ZodUnion.prototype, def => ({
    ...def,
    options: def.options.map(option => ({ _parseSync: (input: ParseInput) => option._parseSync(limitNested(input)) }) as ZodTypeAny),
}));
patchNested<{ innerType: ZodTypeAny }>(ZodCatch.prototype, def => ({
    ...def,
    innerType: { _parse: (input: ParseInput) => def.innerType._parse(limitNested(input)) } as ZodTypeAny,
}));

/** `safeParse` that stops at MAX_ISSUES: Zod 3 has no limit (CVE-2023-54404). */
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
        const common: Common = { issues, async: false, nested: { left: MAX_NESTED_ISSUES } };
        const result = schema._parseSync({ data, path: [], parent: { common } as never });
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
