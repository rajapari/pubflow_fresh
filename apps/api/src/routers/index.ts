import { router } from '../trpc/procedures.js'
import { analyticsRouter }   from './analytics.js'
import { submissionRouter }  from './submission.js'
import { reviewRouter }      from './review.js'
import { proofReviewRouter } from './proofReview.js'
import { copyEditRouter }    from './copyEdit.js'
import { issueRouter }       from './issue.js'
import { assetRouter }       from './asset.js'
import { publicationRouter } from './publication.js'
import { tenantRouter }      from './publication.js'
import { userRouter }        from './user.js'
import { typeSettingRouter } from './typesetting.js'
import { contentRouter } from './content.js'
import { billingRouter }     from './billing.js'
import { grammarRouter }     from './grammar.js'
import { portalRouter }      from './portal.js'
import { styleProfileRouter } from './styleProfile.js'
import { layoutTemplateRouter } from './layoutTemplate.js'
import { editorialRouter } from './editorial.js'
import { publisherRouter } from './publisher.js'
import { setupFileRouter } from './setupFile.js'
import { vendorRouter } from './vendor.js'
import { coauthorRouter } from './coauthor.js'
import { integrityRouter } from './integrity.js'
import { financeRouter } from './finance.js'
import { authorQueryRouter } from './authorQuery.js'
import { alertsRouter } from './alerts.js'
import { marketingRouter } from './marketing.js'
import { emailTemplateRouter } from './emailTemplate.js'
import { auditRouter } from './audit.js'
import { integrationRouter } from './integration.js'
import { toolRouter } from './tool.js'
import { structureImportRouter } from './structureImport.js'
import { roleAssignmentRouter } from './roleAssignment.js'
import { permissionsRouter } from './permissions.js'
import { fileRouter } from './file.js'
import { workspaceRouter } from './workspace.js'

export const appRouter = router({
  analytics:   analyticsRouter,
  submission:  submissionRouter,
  review:      reviewRouter,
  proofReview: proofReviewRouter,
  copyEdit:    copyEditRouter,
  issue:       issueRouter,
  asset:       assetRouter,
  publication: publicationRouter,
  tenant:      tenantRouter,
  user:        userRouter,
  typesetting: typeSettingRouter,
  content: contentRouter,
  billing:     billingRouter,
  grammar:      grammarRouter,
  portal:       portalRouter,
  styleProfile: styleProfileRouter,
  layoutTemplate: layoutTemplateRouter,
  editorial: editorialRouter,
  roleAssignment: roleAssignmentRouter,
  permissions: permissionsRouter,
  file: fileRouter,
  workspace: workspaceRouter,
  publisher: publisherRouter,
  setupFile: setupFileRouter,
  vendor: vendorRouter,
  coauthor: coauthorRouter,
  integrity: integrityRouter,
  finance: financeRouter,
  marketing: marketingRouter,
  authorQuery: authorQueryRouter,
  alerts: alertsRouter,
  emailTemplate: emailTemplateRouter,
  audit: auditRouter,
  integration: integrationRouter,
  tool: toolRouter,
  structureImport: structureImportRouter,
})

export type AppRouter = typeof appRouter
