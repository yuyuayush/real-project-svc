import { Request, Response } from 'express';
import { invoiceService } from './invoice.service.js';
import { asyncHandler } from '../../shared/utils/async-handler.js';
import { UnauthorizedError } from '../../shared/errors/index.js';
import { ApiResponse } from '../../shared/responses/api-response.js';

function getParam(param: string | string[] | undefined): string {
  if (Array.isArray(param)) return param[0] || '';
  return param || '';
}

/**
 * Controller managing invoice lookups, PDF streaming, customer histories, and admin listing.
 */
export class InvoiceController {
  /**
   * Customer/Admin: Retrieve invoice details by order ID
   */
  static getByOrderId = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const orderId = getParam(req.params.orderId || req.params.id);
    const invoice = await invoiceService.getInvoiceByOrderId(orderId, req.user);
    ApiResponse.success(res, invoice);
  });

  /**
   * Customer/Admin: Download invoice PDF by order ID
   */
  static downloadByOrderId = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const orderId = getParam(req.params.orderId || req.params.id);
    const { stream, fileName, fileSize } = await invoiceService.streamInvoicePdf(orderId, req.user);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Length', fileSize);

    stream.pipe(res);
  });

  /**
   * Retrieve invoice by internal ID
   */
  static getById = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const id = getParam(req.params.id);
    const invoice = await invoiceService.getInvoiceById(id, req.user);
    ApiResponse.success(res, invoice);
  });

  /**
   * Customer: Retrieve authenticated user's own invoices
   */
  static getMyInvoices = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    if (!req.user) {
      throw new UnauthorizedError('Authentication required');
    }

    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;
    const skip = req.query.skip ? parseInt(req.query.skip as string, 10) : 0;

    const result = await invoiceService.listUserInvoices(req.user.id, limit, skip);
    ApiResponse.paginated(res, result.invoices, result.total);
  });

  /**
   * Admin: List all invoices across the system with filtering and pagination
   */
  static listAll = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;
    const skip = req.query.skip ? parseInt(req.query.skip as string, 10) : 0;
    const status = req.query.status as string | undefined;
    const search = req.query.search as string | undefined;

    const startDate = req.query.startDate ? new Date(req.query.startDate as string) : undefined;
    const endDate = req.query.endDate ? new Date(req.query.endDate as string) : undefined;

    const result = await invoiceService.listAllInvoices(
      { status, search, startDate, endDate },
      limit,
      skip
    );

    ApiResponse.paginated(res, result.invoices, result.total);
  });

  /**
   * Admin: Force regenerate invoice PDF
   */
  static regeneratePdf = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const id = getParam(req.params.id);
    const isAsync = req.query.async === 'true';
    const result = await invoiceService.regeneratePdf(id, { async: isAsync });
    ApiResponse.success(
      res,
      result,
      isAsync ? 'Invoice PDF regeneration queued successfully' : 'Invoice PDF regenerated successfully'
    );
  });
}
