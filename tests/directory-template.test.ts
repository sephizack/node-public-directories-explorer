import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import vm from 'vm';
import { buildWgetCommand, createDirectoryIndexMiddleware } from '../src/modules/directoryIndex.js';

interface MockAnchor {
    href: string;
    pathname: string;
    attrs: Record<string, string>;
    textContent: string;
    nameText: string;
    sizeText: string;
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    querySelector(selector: string): { textContent: string } | null;
}

function fetchHtml(port: number, urlPath: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const req = http.get(
            { hostname: '127.0.0.1', port, path: urlPath, headers: { Accept: 'text/html' } },
            (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => resolve(data));
            }
        );
        req.on('error', reject);
    });
}

function parseAnchorsFromFilesList(html: string, origin: string): MockAnchor[] {
    const filesUlMatch = html.match(/<ul id="files"[\s\S]*?<\/ul>/);
    if (!filesUlMatch) {
        return [];
    }
    const anchorRegex = /<a href="([^"]+)" class="([^"]*)" title="([^"]*)"><span class="name">([^<]*)<\/span><span class="size">([^<]*)<\/span><span class="date">([^<]*)<\/span><\/a>/g;
    const anchors: MockAnchor[] = [];
    let match: RegExpExecArray | null;
    while ((match = anchorRegex.exec(filesUlMatch[0])) !== null) {
        const [, href, className, title, nameText, sizeText, dateText] = match;
        const attrs: Record<string, string> = { href, class: className, title };
        anchors.push({
            href: `${origin}${href}`,
            pathname: href,
            attrs,
            textContent: `${nameText}${sizeText}${dateText}`,
            nameText,
            sizeText,
            getAttribute(name: string) {
                return name in attrs ? attrs[name] : null;
            },
            setAttribute(name: string, value: string) {
                attrs[name] = value;
            },
            querySelector(selector: string) {
                if (selector === '.name') return { textContent: nameText };
                if (selector === '.size') return { textContent: sizeText };
                return null;
            },
        });
    }
    return anchors;
}

function createScriptRunner(html: string, origin: string) {
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    if (!scriptMatch) {
        throw new Error('Inline script not found in rendered HTML');
    }

    const wgetCommandMatch = html.match(/<code id="wget-command">([\s\S]*?)<\/code>/);
    const decodedWgetCommand = wgetCommandMatch
        ? wgetCommandMatch[1]
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, '\'')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&amp;/g, '&')
        : '';

    const anchors = parseAnchorsFromFilesList(html, origin);
    const makeEl = (initialClass = '', initialText = '') => {
        const attrs: Record<string, string> = {};
        if (initialClass) {
            attrs.class = initialClass;
        }
        return {
            textContent: initialText,
            attrs,
            listeners: {} as Record<string, Array<() => void>>,
            getAttribute(name: string) {
                return name in attrs ? attrs[name] : null;
            },
            setAttribute(name: string, value: string) {
                attrs[name] = value;
            },
            addEventListener(event: string, fn: () => void) {
                this.listeners[event] = this.listeners[event] || [];
                this.listeners[event].push(fn);
            },
        };
    };

    const searchInput = {
        value: '',
        listeners: {} as Record<string, Array<() => void>>,
        addEventListener(event: string, fn: () => void) {
            this.listeners[event] = this.listeners[event] || [];
            this.listeners[event].push(fn);
        },
    };
    const button = makeEl('', 'Get all links');
    const wgetHint = makeEl('hidden', '');
    const wgetSummary = makeEl('', '');
    const wgetCommandEl = makeEl('', decodedWgetCommand);
    const copyWgetButton = makeEl('', 'Copy');
    const closeWgetHintButton = makeEl('', '×');
    const filesEl = {
        querySelectorAll(selector: string) {
            return selector === 'a' ? anchors : [];
        },
    };

    const downloads: Array<{ filename: string; content: string }> = [];
    const copiedTexts: string[] = [];
    const blobContents = new Map<string, string>();
    let blobCounter = 0;

    class MockBlob {
        public content: string;
        constructor(parts: string[]) {
            this.content = parts.join('');
        }
    }

    const windowListeners: Record<string, Array<() => void>> = {};
    const mockWindow = {
        addEventListener(event: string, fn: () => void) {
            windowListeners[event] = windowListeners[event] || [];
            windowListeners[event].push(fn);
        },
    };

    const mockDocument = {
        getElementById(id: string) {
            if (id === 'search') return searchInput;
            if (id === 'get-all-links') return button;
            if (id === 'files') return filesEl;
            if (id === 'wget-hint') return wgetHint;
            if (id === 'wget-summary') return wgetSummary;
            if (id === 'wget-command') return wgetCommandEl;
            if (id === 'copy-wget') return copyWgetButton;
            if (id === 'close-wget-hint') return closeWgetHintButton;
            return null;
        },
        createElement(tag: string) {
            return {
                tag,
                href: '',
                download: '',
                value: '',
                style: {} as Record<string, string>,
                focus: () => undefined,
                select: () => undefined,
                click() {
                    downloads.push({
                        filename: this.download,
                        content: blobContents.get(this.href) || '',
                    });
                },
            };
        },
        execCommand: () => false,
        body: {
            appendChild: () => undefined,
            removeChild: () => undefined,
        },
    };

    const context: Record<string, any> = {
        window: mockWindow,
        document: mockDocument,
        navigator: {
            clipboard: {
                writeText(text: string) {
                    copiedTexts.push(text);
                    return Promise.resolve();
                },
            },
        },
        Blob: MockBlob,
        URL: {
            createObjectURL(blob: MockBlob) {
                const id = `blob:mock-${++blobCounter}`;
                blobContents.set(id, blob.content);
                return id;
            },
            revokeObjectURL: () => undefined,
        },
        setTimeout: (fn: () => void) => {
            fn();
            return 1;
        },
        clearTimeout: () => undefined,
    };

    vm.runInNewContext(scriptMatch[1], context);
    (windowListeners.DOMContentLoaded || []).forEach((fn) => fn());

    return {
        searchInput,
        button,
        wgetHint,
        wgetSummary,
        wgetCommandEl,
        copyWgetButton,
        closeWgetHintButton,
        downloads,
        copiedTexts,
        anchors,
    };
}

describe('Directory template Get all links button', () => {
    let tmpDir: string;
    let server: http.Server;
    let port: number;

    beforeAll((done) => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dir-explorer-test-'));
        fs.mkdirSync(path.join(tmpDir, 'subdir'));
        fs.mkdirSync(path.join(tmpDir, 'only-folders'));
        fs.mkdirSync(path.join(tmpDir, 'only-folders', 'nested'));
        fs.writeFileSync(path.join(tmpDir, 'my movie.mp4'), 'video');
        fs.writeFileSync(path.join(tmpDir, 'readme.txt'), 'hello');
        fs.writeFileSync(path.join(tmpDir, 'empty.txt'), '');
        fs.writeFileSync(path.join(tmpDir, 'notes.directory'), 'not a dir');
        fs.symlinkSync(path.join(tmpDir, 'subdir'), path.join(tmpDir, 'symlink-dir'));
        fs.symlinkSync(path.join(tmpDir, 'missing-target'), path.join(tmpDir, 'broken-link'));
        fs.writeFileSync(path.join(tmpDir, 'subdir', 'child.zip'), 'zip');

        const app = express();
        app.use(
            '/files',
            createDirectoryIndexMiddleware(tmpDir, { name: 'nassephi' })
        );
        app.use(
            '/public-files',
            createDirectoryIndexMiddleware(tmpDir, false)
        );

        server = app.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            port = typeof addr === 'object' && addr ? addr.port : 0;
            done();
        });
    });

    afterAll((done) => {
        server.close(() => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            done();
        });
    });

    test('builds wget command with credentials.name or without auth when disabled', () => {
        expect(buildWgetCommand({ name: 'nassephi' })).toBe(
            'wget --auth-no-challenge --user="nassephi" --ask-password -P downloads -i urls.txt'
        );
        expect(buildWgetCommand(false)).toBe('wget -P downloads -i urls.txt');
        expect(buildWgetCommand(undefined)).toBe('wget -P downloads -i urls.txt');
    });

    test('downloads urls.txt with only files in current directory and reveals dynamic wget hint', async () => {
        const origin = `http://127.0.0.1:${port}`;
        const html = await fetchHtml(port, '/files/');
        expect(html).toContain('id="get-all-links"');
        expect(html).not.toContain('{wget-command}');

        const {
            button,
            wgetHint,
            wgetSummary,
            wgetCommandEl,
            copyWgetButton,
            closeWgetHintButton,
            downloads,
            copiedTexts,
        } = createScriptRunner(html, origin);

        expect(wgetHint.getAttribute('class')).toContain('hidden');

        button.listeners.click.forEach((fn) => fn());

        expect(downloads).toHaveLength(1);
        expect(downloads[0].filename).toBe('urls.txt');
        const lines = downloads[0].content.trim().split('\n');
        expect(lines).toEqual([
            `${origin}/files/empty.txt`,
            `${origin}/files/my%20movie.mp4`,
            `${origin}/files/notes.directory`,
            `${origin}/files/readme.txt`,
        ]);

        expect(wgetHint.getAttribute('class')).not.toContain('hidden');
        expect(wgetSummary.textContent).toContain('4 links');
        expect(wgetCommandEl.textContent).toBe(
            'wget --auth-no-challenge --user="nassephi" --ask-password -P downloads -i urls.txt'
        );

        copyWgetButton.listeners.click.forEach((fn) => fn());
        expect(copiedTexts).toEqual([
            'wget --auth-no-challenge --user="nassephi" --ask-password -P downloads -i urls.txt',
        ]);

        closeWgetHintButton.listeners.click.forEach((fn) => fn());
        expect(wgetHint.getAttribute('class')).toContain('hidden');
    });

    test('omits auth flags in wget command when credentials are disabled', async () => {
        const origin = `http://127.0.0.1:${port}`;
        const html = await fetchHtml(port, '/public-files/');

        const { wgetCommandEl } = createScriptRunner(html, origin);
        expect(wgetCommandEl.textContent).toBe('wget -P downloads -i urls.txt');
    });

    test('excludes parent .. link inside subdirectories', async () => {
        const origin = `http://127.0.0.1:${port}`;
        const html = await fetchHtml(port, '/files/subdir/');

        const { button, downloads, wgetSummary } = createScriptRunner(html, origin);
        button.listeners.click.forEach((fn) => fn());

        expect(downloads).toHaveLength(1);
        expect(downloads[0].content).toBe(`${origin}/files/subdir/child.zip\n`);
        expect(wgetSummary.textContent).toContain('1 link)');
    });

    test('respects the Search filter when filled', async () => {
        const origin = `http://127.0.0.1:${port}`;
        const html = await fetchHtml(port, '/files/');

        const { searchInput, button, downloads } = createScriptRunner(html, origin);
        searchInput.value = 'MOVIE';
        searchInput.listeners.input.forEach((fn) => fn());
        button.listeners.click.forEach((fn) => fn());

        expect(downloads).toHaveLength(1);
        expect(downloads[0].filename).toBe('urls.txt');
        expect(downloads[0].content).toBe(`${origin}/files/my%20movie.mp4\n`);
    });

    test('does not download or show wget hint when no files match', async () => {
        const origin = `http://127.0.0.1:${port}`;
        const onlyFoldersHtml = await fetchHtml(port, '/files/only-folders/');

        const onlyFolders = createScriptRunner(onlyFoldersHtml, origin);
        onlyFolders.button.listeners.click.forEach((fn) => fn());
        expect(onlyFolders.downloads).toHaveLength(0);
        expect(onlyFolders.wgetHint.getAttribute('class')).toContain('hidden');

        const rootHtml = await fetchHtml(port, '/files/');
        const noMatch = createScriptRunner(rootHtml, origin);
        noMatch.searchInput.value = 'does-not-exist';
        noMatch.searchInput.listeners.input.forEach((fn) => fn());
        noMatch.button.listeners.click.forEach((fn) => fn());
        expect(noMatch.downloads).toHaveLength(0);
        expect(noMatch.wgetHint.getAttribute('class')).toContain('hidden');
    });
});
