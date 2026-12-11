#!/usr/bin/env node
// Writes the release tag and repository into product.json before a release build, so a client
// connecting to WSL (or any remote that reads serverDownloadUrlTemplate) downloads the server
// built in the same run. The server must come from the same commit as the client.
// Usage: stamp-release.mjs <tag> [owner/repo]   (repo defaults to $GITHUB_REPOSITORY)
import fs from 'node:fs';
import path from 'node:path';

const [tag, repo = process.env.GITHUB_REPOSITORY] = process.argv.slice(2);
if (!tag || !repo) {
	console.error('usage: stamp-release.mjs <tag> [owner/repo]');
	process.exit(1);
}

const file = path.join(import.meta.dirname, '../../product.json');
const product = JSON.parse(fs.readFileSync(file, 'utf8'));
product.release = tag;
product.serverDownloadUrlTemplate = product.serverDownloadUrlTemplate.replace(/github\.com\/[^/]+\/[^/]+\/releases/, `github.com/${repo}/releases`);
fs.writeFileSync(file, JSON.stringify(product, null, '\t') + '\n');
console.log(`release ${tag}, server ${product.serverDownloadUrlTemplate}`);
