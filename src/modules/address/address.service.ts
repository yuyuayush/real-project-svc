import { addressRepository } from '../../repositories/address.repository.js';
import { CreateAddressInput, UpdateAddressInput, IAddress } from '../../types/index.js';
import { NotFoundError } from '../../shared/errors/index.js';

/**
 * Address management service.
 * Handles customer shipping and billing addresses, ensuring valid default selection.
 */
export class AddressService {
  /**
   * Retrieves all saved addresses for a user.
   */
  async getUserAddresses(userId: string): Promise<IAddress[]> {
    return addressRepository.findByUserId(userId);
  }

  /**
   * Retrieves a single address by user ID and address ID.
   */
  async getAddressById(userId: string, addressId: string): Promise<IAddress> {
    const address = await addressRepository.findById(addressId, userId);
    if (!address) {
      throw new NotFoundError(`Address with ID ${addressId} not found`);
    }
    return address;
  }

  /**
   * Creates a new address for a user. If this is the user's first address,
   * it is automatically set as the default.
   */
  async createAddress(userId: string, input: CreateAddressInput): Promise<IAddress> {
    const existingAddresses = await addressRepository.findByUserId(userId);
    const isDefault = existingAddresses.length === 0 ? true : !!input.isDefault;

    return addressRepository.create({
      userId,
      fullName: input.fullName,
      phone: input.phone,
      line1: input.line1,
      line2: input.line2,
      city: input.city,
      state: input.state,
      postalCode: input.postalCode,
      country: input.country || 'United States',
      label: input.label || 'Home',
      isDefault,
    });
  }

  /**
   * Updates an existing address.
   */
  async updateAddress(userId: string, addressId: string, input: UpdateAddressInput): Promise<IAddress> {
    const existing = await addressRepository.findById(addressId, userId);
    if (!existing) {
      throw new NotFoundError(`Address with ID ${addressId} not found`);
    }

    const updated = await addressRepository.update(addressId, userId, input);
    if (!updated) {
      throw new NotFoundError(`Address with ID ${addressId} could not be updated`);
    }
    return updated;
  }

  /**
   * Deletes an address. If the deleted address was default, promotes the next
   * available address to default.
   */
  async deleteAddress(userId: string, addressId: string): Promise<boolean> {
    const existing = await addressRepository.findById(addressId, userId);
    if (!existing) {
      throw new NotFoundError(`Address with ID ${addressId} not found`);
    }

    const wasDefault = existing.isDefault;
    const deleted = await addressRepository.delete(addressId, userId);

    if (deleted && wasDefault) {
      const remaining = await addressRepository.findByUserId(userId);
      if (remaining.length > 0) {
        await addressRepository.setDefault(remaining[0].id, userId);
      }
    }

    return deleted;
  }

  /**
   * Sets an address as the user's primary default address.
   */
  async setDefaultAddress(userId: string, addressId: string): Promise<IAddress> {
    const existing = await addressRepository.findById(addressId, userId);
    if (!existing) {
      throw new NotFoundError(`Address with ID ${addressId} not found`);
    }

    const updated = await addressRepository.setDefault(addressId, userId);
    if (!updated) {
      throw new NotFoundError(`Address with ID ${addressId} could not be updated`);
    }
    return updated;
  }
}

export const addressService = new AddressService();
