import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
export default {
    mode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
    target: 'node',
    entry: './src/index.js',
    output: { path: path.join(root, 'dist'), filename: 'index.js', library: { type: 'module' }, clean: true },
    experiments: { outputModule: true },
    externals: {
        '@cocreate/utils': 'commonjs @cocreate/utils',
        'node:dgram': 'commonjs node:dgram',
        'node:dns/promises': 'commonjs node:dns/promises'
    }
};
