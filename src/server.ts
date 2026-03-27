import express from 'express';
import cors from 'cors';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { renderJob, getJobStatus, downloadJob, validateCode, cleanupJob } from './renderer';

const app = express();
const PORT = process.env.PORT || 3100;

// Ensure directories exist
const RENDERS_DIR = path.resolve('/app/renders');
const EXPORTS_DIR = path.resolve('/app/exports');
[RENDERS_DIR, EXPORTS_DIR].forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Multer for asset uploads
const storage = multer.diskStorage({
    destination: (req, _file, cb) => {
        const jobId = (req as any).jobId || uuidv4();
        (req as any).jobId = jobId;
        const assetDir = path.join(RENDERS_DIR, jobId, 'assets');
        fs.mkdirSync(assetDir, { recursive: true });
        cb(null, assetDir);
    },
    filename: (_req, file, cb) => {
        cb(null, file.originalname);
    }
});
const upload = multer({ storage, limits: { fileSize: 100 * 1024 * 1024 } }); // 100MB

// ─── Health Check ────────────────────────────────────────────
app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'remotion-render-server', timestamp: new Date().toISOString() });
});

// ─── POST /render ────────────────────────────────────────────
// Receives TSX code and optional asset files, starts async render
app.post('/render', upload.array('assets', 20), async (req, res) => {
    try {
        const jobId = (req as any).jobId || uuidv4();
        const {
            code,
            files,
            compositionId = 'Scene',
            width = 1920,
            height = 1080,
            fps = 30,
            durationInFrames = 300
        } = req.body;

        let parsedFiles: { filename: string; code: string }[] | undefined = undefined;
        try {
            if (files) {
                parsedFiles = typeof files === 'string' ? JSON.parse(files) : files;
            }
        } catch (e) {
            return res.status(400).json({ error: 'Invalid files array format (must be JSON string if sent via FormData)' });
        }

        if (!code && (!parsedFiles || parsedFiles.length === 0)) {
            return res.status(400).json({ error: 'Missing required field: either code (string) or files (array of {filename, code})' });
        }

        // Parse numeric values (they come as strings from form data)
        const config = {
            jobId,
            code,
            files: parsedFiles,
            compositionId: String(compositionId),
            width: Number(width),
            height: Number(height),
            fps: Number(fps),
            durationInFrames: Number(durationInFrames),
            assets: (req.files as Express.Multer.File[]) || []
        };

        // Start render asynchronously
        renderJob(config).catch(err => {
            console.error(`[Job ${jobId}] Render failed:`, err.message);
        });

        res.status(202).json({
            jobId,
            status: 'queued',
            statusUrl: `/status/${jobId}`,
            downloadUrl: `/download/${jobId}`,
            message: 'Render job queued. Poll /status/:jobId for progress.'
        });
    } catch (err: any) {
        console.error('Error creating render job:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── GET /status/:jobId ──────────────────────────────────────
app.get('/status/:jobId', (req, res) => {
    const status = getJobStatus(req.params.jobId);
    if (!status) {
        return res.status(404).json({ error: 'Job not found' });
    }
    res.json(status);
});

// ─── GET /download/:jobId ────────────────────────────────────
app.get('/download/:jobId', (req, res) => {
    const result = downloadJob(req.params.jobId);
    if (!result) {
        return res.status(404).json({ error: 'Job not found or not yet complete' });
    }
    res.download(result.filePath, result.filename);
});

// ─── POST /validate ──────────────────────────────────────────
// Dry-run compilation check of TSX code
app.post('/validate', async (req, res) => {
    try {
        const { code, files } = req.body;

        let parsedFiles: { filename: string; code: string }[] | undefined = undefined;
        if (files) {
            parsedFiles = typeof files === 'string' ? JSON.parse(files) : files;
        }

        if (!code && (!parsedFiles || parsedFiles.length === 0)) {
            return res.status(400).json({ error: 'Missing required field: either code or files array' });
        }
        const result = await validateCode(code, parsedFiles);
        res.json(result);
    } catch (err: any) {
        res.status(500).json({ error: err.message });
    }
});

// ─── DELETE /cleanup/:jobId ──────────────────────────────────
app.delete('/cleanup/:jobId', (req, res) => {
    try {
        cleanupJob(req.params.jobId);
        res.json({ status: 'cleaned', jobId: req.params.jobId });
    } catch (err: any) {
        res.status(500).json({ error: err.message });
    }
});

// ─── Start Server ────────────────────────────────────────────
app.listen(PORT, () => {
    console.log(`🎬 Remotion Render Server running on port ${PORT}`);
    console.log(`   Renders dir: ${RENDERS_DIR}`);
    console.log(`   Exports dir: ${EXPORTS_DIR}`);
});
