import { Response } from 'express';

/**
 * Standard API Response envelope structure.
 */
export interface StandardApiResponse<T = unknown> {
  success: boolean;
  message?: string;
  data?: T;
  count?: number;
  total?: number;
  errorCode?: string;
  errors?: unknown;
  timestamp: string;
}

/**
 * Enterprise API Response helper ensuring uniform responses across all controllers.
 */
export class ApiResponse {
  /**
   * Return a 200 OK success response.
   */
  static success<T>(
    res: Response,
    data?: T,
    message?: string,
    statusCode: number = 200
  ): Response {
    const payload: StandardApiResponse<T> = {
      success: true,
      ...(message ? { message } : {}),
      ...(data !== undefined ? { data } : {}),
      timestamp: new Date().toISOString(),
    };
    return res.status(statusCode).json(payload);
  }

  /**
   * Return a 201 Created response.
   */
  static created<T>(
    res: Response,
    data: T,
    message: string = 'Resource created successfully'
  ): Response {
    return this.success(res, data, message, 201);
  }

  /**
   * Return a paginated or list response with count/total.
   */
  static paginated<T extends unknown[]>(
    res: Response,
    data: T,
    total?: number,
    message?: string
  ): Response {
    const payload: StandardApiResponse<T> = {
      success: true,
      count: data.length,
      ...(typeof total === 'number' ? { total } : { total: data.length }),
      ...(message ? { message } : {}),
      data,
      timestamp: new Date().toISOString(),
    };
    return res.status(200).json(payload);
  }

  /**
   * Return a standardized error response.
   */
  static error(
    res: Response,
    message: string,
    statusCode: number = 500,
    errorCode?: string,
    errors?: unknown
  ): Response {
    const payload: StandardApiResponse = {
      success: false,
      message,
      ...(errorCode ? { errorCode } : {}),
      ...(errors ? { errors } : {}),
      timestamp: new Date().toISOString(),
    };
    return res.status(statusCode).json(payload);
  }
}
