import { Request, Response } from 'express';
import { productService } from './product.service.js';
import { asyncHandler } from '../../shared/utils/async-handler.js';
import { ApiResponse } from '../../shared/responses/api-response.js';
import { NotFoundError } from '../../shared/errors/index.js';

export class ProductController {
  static listProducts = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const { category, inStock, search, sort } = req.query;

    const products = await productService.getAllProducts({
      category: typeof category === 'string' ? category : undefined,
      inStock: inStock === 'true' ? true : inStock === 'false' ? false : undefined,
      search: typeof search === 'string' ? search : undefined,
      sort: typeof sort === 'string' ? sort : undefined,
    });

    ApiResponse.paginated(res, products);
  });

  static getProductById = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const id = req.params.id as string;
    const product = await productService.getProductById(id);

    if (!product) {
      throw new NotFoundError(`Product '${id}' not found`);
    }

    ApiResponse.success(res, product);
  });
}
