import { RequestHandler } from 'express';
import serveIndex from 'serve-index';

export interface CredentialsConfig {
    name?: string;
    password?: string;
    realm?: string;
}

function escapeShellDoubleQuoted(value: string): string {
    return value.replace(/(["\\$`])/g, '\\$1');
}

export function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function buildWgetCommand(credentials: CredentialsConfig | false | undefined): string {
    if (credentials && credentials.name) {
        const escapedUser = escapeShellDoubleQuoted(credentials.name);
        return `wget --auth-no-challenge --user="${escapedUser}" --ask-password -P downloads -i urls.txt`;
    }
    return 'wget -P downloads -i urls.txt';
}

export function createDirectoryIndexMiddleware(
    localPath: string,
    credentials: CredentialsConfig | false | undefined
): RequestHandler {
    const escapedWgetCommand = escapeHtml(buildWgetCommand(credentials));
    const serveIndexMiddleware = serveIndex(localPath, {
        icons: true,
        stylesheet: './public/style.css',
        template: './public/directory.html',
        filter: (filename, index, files, dir) => {
            if (dir.indexOf('/@') !== -1) {
                return false;
            }
            if (filename.indexOf('@') === 0) {
                return false;
            }
            return true;
        },
        view: 'details',
    });

    return (req, res, next) => {
        const originalEnd = res.end.bind(res);

        res.end = ((chunk?: any, encodingOrCb?: any, cb?: any) => {
            const contentType = String(res.getHeader('Content-Type') || '');
            if (
                (typeof chunk === 'string' || Buffer.isBuffer(chunk)) &&
                contentType.indexOf('text/html') === 0
            ) {
                const body = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
                const rendered = body.split('{wget-command}').join(escapedWgetCommand);
                if (!res.headersSent) {
                    res.setHeader('Content-Length', Buffer.byteLength(rendered, 'utf8'));
                }
                const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
                return originalEnd(rendered, 'utf8', callback);
            }
            return originalEnd(chunk, encodingOrCb, cb);
        }) as typeof res.end;

        serveIndexMiddleware(req, res, (err?: any) => {
            res.end = originalEnd;
            next(err);
        });
    };
}
