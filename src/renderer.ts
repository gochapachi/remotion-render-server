import path from 'path';
import fs from 'fs';
import { execSync, exec } from 'child_process';
import { v4 as uuidv4 } from 'uuid';

const RENDERS_DIR = path.resolve('/app/renders');
const EXPORTS_DIR = path.resolve('/app/exports');
const MAX_RENDER_TIME = Number(process.env.MAX_RENDER_TIME) || 600; // 10 minutes

// ─── Job Status Store ────────────────────────────────────────
interface JobStatus {
    jobId: string;
    status: 'queued' | 'writing_files' | 'bundling' | 'rendering' | 'done' | 'error';
    progress?: number;
    error?: string;
    outputFile?: string;
    createdAt: string;
    updatedAt: string;
}

const jobStore = new Map<string, JobStatus>();

function updateJob(jobId: string, update: Partial<JobStatus>) {
    const existing = jobStore.get(jobId) || {
        jobId,
        status: 'queued' as const,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };
    jobStore.set(jobId, { ...existing, ...update, updatedAt: new Date().toISOString() });
}

// ─── Render Configuration ────────────────────────────────────
interface RenderConfig {
    jobId: string;
    code?: string;
    files?: { filename: string; code: string }[];
    compositionId: string;
    width: number;
    height: number;
    fps: number;
    durationInFrames: number;
    assets: Express.Multer.File[];
}

// ─── Core Root.tsx Template ──────────────────────────────────
function generateRootTsx(compositionId: string, width: number, height: number, fps: number, durationInFrames: number): string {
    return `import React from 'react';
import { Composition } from 'remotion';
import { Scene } from './Scene';

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="${compositionId}"
        component={Scene}
        durationInFrames={${durationInFrames}}
        fps={${fps}}
        width={${width}}
        height={${height}}
      />
    </>
  );
};
`;
}

// ─── Wrapper for AI-generated scene code ─────────────────────
function wrapSceneCode(rawCode: string): string {
    // If the code already has proper exports and imports, use as-is
    // Otherwise, wrap it to ensure it's a valid Remotion component
    const hasDefaultExport = /export\s+default/.test(rawCode);
    const hasNamedSceneExport = /export\s+(?:const|function|class)\s+Scene/.test(rawCode);
    const hasRemotionImport = /from\s+['"]remotion['"]/.test(rawCode);

    // If code looks complete, just ensure the named export is present
    if (hasRemotionImport && (hasDefaultExport || hasNamedSceneExport)) {
        // Ensure we export { Scene } if only default export exists
        if (hasDefaultExport && !hasNamedSceneExport) {
            return rawCode + '\nexport { default as Scene } from "./Scene";\n';
        }
        return rawCode;
    }

    // If code is a raw component body, wrap it
    return `import React from 'react';
import {
  AbsoluteFill,
  useCurrentFrame,
  useVideoConfig,
  interpolate,
  spring,
  Sequence,
  Img,
  Audio,
  staticFile,
} from 'remotion';

${rawCode}

// Ensure Scene is exported
${!hasNamedSceneExport && !hasDefaultExport ? 'export { Scene };' : ''}
`;
}

// ─── Main Render Function ────────────────────────────────────
export async function renderJob(config: RenderConfig): Promise<void> {
    const { jobId, code, compositionId, width, height, fps, durationInFrames } = config;
    const jobDir = path.join(RENDERS_DIR, jobId);
    const srcDir = path.join(jobDir, 'src');
    const outputFile = path.join(EXPORTS_DIR, `${jobId}.mp4`);

    try {
        updateJob(jobId, { status: 'writing_files' });
        console.log(`[Job ${jobId}] Writing files...`);

        // Create directory structure
        fs.mkdirSync(srcDir, { recursive: true });
        fs.mkdirSync(path.join(jobDir, 'public'), { recursive: true });

        // Copy assets to public dir if they exist
        const assetsDir = path.join(jobDir, 'assets');
        const publicAssetsDir = path.join(jobDir, 'public', 'assets');
        if (fs.existsSync(assetsDir)) {
            fs.mkdirSync(publicAssetsDir, { recursive: true });
            const assetFiles = fs.readdirSync(assetsDir);
            for (const file of assetFiles) {
                fs.copyFileSync(path.join(assetsDir, file), path.join(publicAssetsDir, file));
            }
        }

        // Write the code files
        if (config.files && config.files.length > 0) {
            for (const file of config.files) {
                const safeName = path.basename(file.filename);
                fs.writeFileSync(path.join(srcDir, safeName), file.code, 'utf-8');
            }
            // Write an index.ts entry point that imports from Main.tsx
            fs.writeFileSync(path.join(srcDir, 'index.ts'), `
import { registerRoot } from 'remotion';
import { RemotionRoot } from './Main';
registerRoot(RemotionRoot);
`, 'utf-8');
        } else if (config.code) {
            // Write the Root.tsx (Legacy single-file mode)
            const rootCode = generateRootTsx(compositionId, width, height, fps, durationInFrames);
            fs.writeFileSync(path.join(srcDir, 'Root.tsx'), rootCode, 'utf-8');

            // Write the Scene.tsx (AI-generated code)
            const sceneCode = wrapSceneCode(config.code);
            fs.writeFileSync(path.join(srcDir, 'Scene.tsx'), sceneCode, 'utf-8');

            // Write an index.ts entry point for Remotion
            fs.writeFileSync(path.join(srcDir, 'index.ts'), `
import { registerRoot } from 'remotion';
import { RemotionRoot } from './Root';
registerRoot(RemotionRoot);
`, 'utf-8');
        } else {
            throw new Error('Must provide either code string or files array');
        }

        // Write a tsconfig for the job
        fs.writeFileSync(path.join(jobDir, 'tsconfig.json'), JSON.stringify({
            compilerOptions: {
                target: "ES2020",
                module: "commonjs",
                jsx: "react-jsx",
                strict: false,
                esModuleInterop: true,
                skipLibCheck: true,
                moduleResolution: "node",
                resolveJsonModule: true,
                outDir: "./dist"
            },
            include: ["src/**/*"]
        }, null, 2), 'utf-8');

        // Write a package.json for the job (so Remotion can find deps)
        fs.writeFileSync(path.join(jobDir, 'package.json'), JSON.stringify({
            name: `render-job-${jobId}`,
            version: "1.0.0",
            dependencies: {}
        }, null, 2), 'utf-8');

        // ─── Bundle Phase ──────────────────────────
        updateJob(jobId, { status: 'bundling' });
        console.log(`[Job ${jobId}] Bundling...`);

        // Use Remotion CLI to render — it handles bundling internally
        // We'll use npx remotion render with the entry point
        const entryPoint = path.join(srcDir, 'index.ts');

        // ─── Render Phase ──────────────────────────
        updateJob(jobId, { status: 'rendering', progress: 0 });
        console.log(`[Job ${jobId}] Rendering video...`);

        // Create symlinks to node_modules so the job can find remotion packages
        const nodeModulesLink = path.join(jobDir, 'node_modules');
        if (!fs.existsSync(nodeModulesLink)) {
            fs.symlinkSync('/app/node_modules', nodeModulesLink, 'dir');
        }

        // Execute remotion render
        const renderCmd = [
            'npx', 'remotion', 'render',
            entryPoint,
            compositionId,
            outputFile,
            '--log=verbose',
            '--timeout=' + (MAX_RENDER_TIME * 1000),
        ].join(' ');

        await new Promise<void>((resolve, reject) => {
            const proc = exec(renderCmd, {
                cwd: jobDir,
                env: {
                    ...process.env,
                    NODE_PATH: '/app/node_modules',
                },
                timeout: MAX_RENDER_TIME * 1000,
                maxBuffer: 50 * 1024 * 1024 // 50MB stdout buffer
            }, (error, stdout, stderr) => {
                if (error) {
                    console.error(`[Job ${jobId}] Render error:`, error.message);
                    console.error(`[Job ${jobId}] stderr:`, stderr);
                    reject(new Error(`Render failed: ${error.message}\n\nStderr:\n${stderr}\n\nStdout:\n${stdout}`));
                    return;
                }
                console.log(`[Job ${jobId}] Render complete.`);
                resolve();
            });

            // Track progress from stdout
            proc.stdout?.on('data', (data: string) => {
                const progressMatch = data.match(/(\d+)%/);
                if (progressMatch) {
                    updateJob(jobId, { progress: parseInt(progressMatch[1]) });
                }
            });
        });

        // Verify output exists
        if (!fs.existsSync(outputFile)) {
            throw new Error('Render completed but output file not found');
        }

        updateJob(jobId, { status: 'done', progress: 100, outputFile });
        console.log(`[Job ${jobId}] ✅ Done! Output: ${outputFile}`);

    } catch (err: any) {
        updateJob(jobId, { status: 'error', error: err.message });
        console.error(`[Job ${jobId}] ❌ Failed:`, err.message);
        throw err;
    }
}

// ─── Get Status ──────────────────────────────────────────────
export function getJobStatus(jobId: string): JobStatus | null {
    return jobStore.get(jobId) || null;
}

// ─── Download Job ────────────────────────────────────────────
export function downloadJob(jobId: string): { filePath: string; filename: string } | null {
    const job = jobStore.get(jobId);
    if (!job || job.status !== 'done' || !job.outputFile) return null;
    if (!fs.existsSync(job.outputFile)) return null;
    return {
        filePath: job.outputFile,
        filename: `${jobId}.mp4`
    };
}

// ─── Validate Code (dry compile check) ───────────────────────
export async function validateCode(code?: string, files?: { filename: string; code: string }[]): Promise<{ valid: boolean; errors?: string[] }> {
    const tempId = `validate-${uuidv4()}`;
    const tempDir = path.join(RENDERS_DIR, tempId, 'src');

    try {
        fs.mkdirSync(tempDir, { recursive: true });

        if (files && files.length > 0) {
            for (const file of files) {
                const safeName = path.basename(file.filename);
                fs.writeFileSync(path.join(tempDir, safeName), file.code, 'utf-8');
            }
            fs.writeFileSync(path.join(tempDir, 'index.ts'), `
import { registerRoot } from 'remotion';
import { RemotionRoot } from './Main';
registerRoot(RemotionRoot);
`, 'utf-8');
        } else if (code) {
            const sceneCode = wrapSceneCode(code);
            fs.writeFileSync(path.join(tempDir, 'Scene.tsx'), sceneCode, 'utf-8');
            fs.writeFileSync(path.join(tempDir, 'Root.tsx'), generateRootTsx('Validate', 1920, 1080, 30, 150), 'utf-8');
            fs.writeFileSync(path.join(tempDir, 'index.ts'), `
import { registerRoot } from 'remotion';
import { RemotionRoot } from './Root';
registerRoot(RemotionRoot);
`, 'utf-8');
        } else {
            return { valid: false, errors: ['No code or files provided'] };
        }

        // Write tsconfig for the temp project
        const tempRoot = path.join(RENDERS_DIR, tempId);
        fs.writeFileSync(path.join(tempRoot, 'tsconfig.json'), JSON.stringify({
            compilerOptions: {
                target: "ES2020",
                module: "commonjs",
                jsx: "react-jsx",
                strict: false,
                esModuleInterop: true,
                skipLibCheck: true,
                noEmit: true,
                moduleResolution: "node"
            },
            include: ["src/**/*"]
        }, null, 2), 'utf-8');

        // Symlink node_modules
        const nodeModulesLink = path.join(tempRoot, 'node_modules');
        if (!fs.existsSync(nodeModulesLink)) {
            fs.symlinkSync('/app/node_modules', nodeModulesLink, 'dir');
        }

        // Run tsc --noEmit to check for type errors
        try {
            execSync('npx tsc --noEmit', {
                cwd: tempRoot,
                timeout: 30000,
                stdio: 'pipe'
            });
            return { valid: true };
        } catch (tscError: any) {
            const output = tscError.stdout?.toString() || tscError.stderr?.toString() || tscError.message;
            const errors = output.split('\n').filter((line: string) => line.includes('error TS'));
            return { valid: false, errors };
        }
    } finally {
        // Cleanup temp directory
        const tempRoot = path.join(RENDERS_DIR, tempId);
        if (fs.existsSync(tempRoot)) {
            fs.rmSync(tempRoot, { recursive: true, force: true });
        }
    }
}

// ─── Cleanup ─────────────────────────────────────────────────
export function cleanupJob(jobId: string): void {
    // Remove render directory
    const jobDir = path.join(RENDERS_DIR, jobId);
    if (fs.existsSync(jobDir)) {
        fs.rmSync(jobDir, { recursive: true, force: true });
    }

    // Remove exported video
    const outputFile = path.join(EXPORTS_DIR, `${jobId}.mp4`);
    if (fs.existsSync(outputFile)) {
        fs.unlinkSync(outputFile);
    }

    // Remove from store
    jobStore.delete(jobId);

    console.log(`[Job ${jobId}] 🧹 Cleaned up.`);
}
