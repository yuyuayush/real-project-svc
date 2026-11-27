import { Request, Response } from 'express';
import { z } from 'zod';
import { addressService } from './address.service.js';
import { asyncHandler } from '../../shared/utils/async-handler.js';
import { validateSchema } from '../../utils/validator.js';
import { ApiResponse } from '../../shared/responses/api-response.js';

export const createAddressSchema = z.object({
  fullName: z.string().min(2, 'Full recipient name must be at least 2 characters'),
  phone: z.string().min(6, 'Valid contact phone number is required'),
  line1: z.string().min(3, 'Street address line 1 is required'),
  line2: z.string().optional(),
  city: z.string().min(2, 'City is required'),
  state: z.string().optional(),
  postalCode: z.string().min(2, 'ZIP / Postal code is required'),
  country: z.string().min(2, 'Country is required').default('United States'),
  label: z.string().default('Home'),
  isDefault: z.boolean().optional(),
});

export const updateAddressSchema = createAddressSchema.partial();

/**
 * Controller managing customer shipping and billing addresses.
 */
export class AddressController {
  private static getUserId(req: Request): string {
    if (req.user?.id) {
      return req.user.id;
    }
    const headerUserId = req.headers['x-user-id'] as string;
    if (headerUserId) return headerUserId;
    return 'usr_pf_892348912'; // Default demo user in local development
  }

  static list = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const userId = AddressController.getUserId(req);
    const addresses = await addressService.getUserAddresses(userId);
    ApiResponse.paginated(res, addresses);
  });

  static getById = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const userId = AddressController.getUserId(req);
    const addressId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const address = await addressService.getAddressById(userId, addressId);
    ApiResponse.success(res, address);
  });

  static create = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const userId = AddressController.getUserId(req);
    const data = validateSchema(createAddressSchema, req.body);
    const address = await addressService.createAddress(userId, data);
    ApiResponse.created(res, address, 'Address saved successfully in MongoDB Compass');
  });

  static update = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const userId = AddressController.getUserId(req);
    const addressId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const data = validateSchema(updateAddressSchema, req.body);
    const address = await addressService.updateAddress(userId, addressId, data);
    ApiResponse.success(res, address, 'Address updated successfully');
  });

  static delete = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const userId = AddressController.getUserId(req);
    const addressId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    await addressService.deleteAddress(userId, addressId);
    ApiResponse.success(res, null, 'Address removed successfully');
  });

  static setDefault = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const userId = AddressController.getUserId(req);
    const addressId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const address = await addressService.setDefaultAddress(userId, addressId);
    ApiResponse.success(res, address, 'Default address updated successfully');
  });
}
