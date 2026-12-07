const router = require('express').Router();
const { authenticate, requirePageAccess, authorize, requireAgentManageAccess } = require('../middleware/auth');
const { remoteActionLimiter } = require('../middleware/rateLimiters');
const ctrl = require('../controllers/nessusStatusController');
const { uploadMiddleware } = require('../services/installerStoreService');

const guard      = [authenticate, requirePageAccess('nessus_status')];
const adminGuard = [authenticate, requirePageAccess('nessus_status'), authorize('admin', 'superadmin')];
// Install specifically also admits users granted the can_manage_agents flag
// (Administration > Password & Page Control), not just admin/superadmin.
const agentGuard = [authenticate, requirePageAccess('nessus_status'), requireAgentManageAccess];

router.get('/',                ...guard,      ctrl.get);
router.post('/verify',         ...guard,      ctrl.verify);
router.post('/service-action', ...adminGuard, ctrl.serviceAction);
router.get('/install-config',  ...guard,      ctrl.getInstallConfig);
router.put('/install-config',  ...adminGuard, ctrl.saveInstallConfig);
// Upload a new Nessus Agent package version; auth runs before multer touches disk.
router.post('/install-config/upload', ...adminGuard, uploadMiddleware, ctrl.uploadInstallerFile);
router.post('/install',        ...agentGuard, remoteActionLimiter, ctrl.install);
router.post('/install-async',  ...agentGuard, remoteActionLimiter, ctrl.installAsync);
router.get('/install-status/:id', ...agentGuard, ctrl.installStatus);
router.get('/install-log',    ...guard,      ctrl.getInstallLog);
router.delete('/install-log',  ...adminGuard, ctrl.clearInstallLog);
router.post('/cleanup-non-applicable', ...adminGuard, ctrl.cleanupNonApplicable);

module.exports = router;
