import { Router, Request, Response } from 'express';
import path from 'path';
import fs from 'fs';

const router = Router();

// Serve the admin dashboard SPA at `/` and at `/admin` — the address the
// startup log announces. It used to be served at `/` only, so following that
// address led to a 404.
const serveDashboard = (_req: Request, res: Response) => {
  const htmlPath = path.resolve(__dirname, 'index.html');
  if (fs.existsSync(htmlPath)) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.sendFile(htmlPath, { maxAge: 0 });
  } else {
    res.status(404).send('Dashboard not found. Build the dashboard first.');
  }
};

router.get('/', serveDashboard);
// Only GET: the /admin/… paths below it are the admin API.
router.get('/admin', serveDashboard);

export default router;
