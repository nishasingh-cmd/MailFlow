import { Response } from 'express';
import { AuthenticatedRequest } from '../../middleware/auth.middleware';
import { CampaignsService } from './campaigns.service';
import { firstZodMessage } from '../../utils/zod-error';
import {
  createCampaignSchema,
  updateCampaignSchema,
  queryCampaignsSchema,
} from './campaigns.validation';

export class CampaignsController {
  /**
   * POST /campaigns — Create a new campaign
   */
  static async create(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const validated = createCampaignSchema.parse(req.body);
      const userId = req.user!.userId;
      const campaign = await CampaignsService.createCampaign(userId, validated);
      res.status(201).json({ success: true, data: campaign });
    } catch (error: unknown) {
      const err = error as { name?: string; errors?: { message?: string }[] };
      if (err.name === 'ZodError') {
        res.status(400).json({ error: firstZodMessage(err) ?? 'Invalid campaign data' });
        return;
      }
      console.error('[campaigns.controller] Create error:', error);
      res.status(500).json({ error: 'Failed to create campaign' });
    }
  }

  /**
   * GET /campaigns — List campaigns (paginated + filtered)
   */
  static async list(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const validated = queryCampaignsSchema.parse(req.query);
      const userId = req.user!.userId;
      const result = await CampaignsService.getCampaigns(userId, validated);
      res.status(200).json({ success: true, data: result });
    } catch (error: unknown) {
      const err = error as { name?: string; errors?: { message?: string }[] };
      if (err.name === 'ZodError') {
        res.status(400).json({ error: firstZodMessage(err) ?? 'Invalid query parameters' });
        return;
      }
      console.error('[campaigns.controller] List error:', error);
      res.status(500).json({ error: 'Failed to fetch campaigns' });
    }
  }

  /**
   * GET /campaigns/:id — Get campaign detail
   */
  static async getById(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const userId = req.user!.userId;
      const campaign = await CampaignsService.getCampaignById(userId, id);
      res.status(200).json({ success: true, data: campaign });
    } catch (error: unknown) {
      const err = error as { message?: string };
      if (err.message === 'CAMPAIGN_NOT_FOUND') {
        res.status(404).json({ error: 'Campaign not found' });
        return;
      }
      console.error('[campaigns.controller] Get by ID error:', error);
      res.status(500).json({ error: 'Failed to fetch campaign' });
    }
  }

  /**
   * GET /campaigns/dataset-columns?datasetId=... — Get unique columns for a dataset
   */
  static async getDatasetColumns(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const datasetId = (req.query.datasetId as string) || (req.query.id as string);
      if (!datasetId) {
        res.status(400).json({ error: 'datasetId query parameter is required' });
        return;
      }
      const userId = req.user!.userId;
      const result = await CampaignsService.getDatasetColumns(userId, datasetId);
      res.status(200).json({ success: true, data: result });
    } catch (error: unknown) {
      const err = error as { message?: string };
      if (err.message === 'DATASET_NOT_FOUND') {
        res.status(404).json({ error: 'Dataset not found or unauthorized' });
        return;
      }
      console.error('[campaigns.controller] Get dataset columns error:', error);
      res.status(500).json({ error: 'Failed to fetch dataset columns' });
    }
  }

  /**
   * PATCH /campaigns/:id — Update campaign
   */
  static async update(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const validated = updateCampaignSchema.parse(req.body);
      const userId = req.user!.userId;
      const campaign = await CampaignsService.updateCampaign(userId, id, validated);
      res.status(200).json({ success: true, data: campaign });
    } catch (error: unknown) {
      const err = error as { name?: string; message?: string; errors?: { message?: string }[] };
      if (err.name === 'ZodError') {
        res.status(400).json({ error: firstZodMessage(err) ?? 'Invalid update data' });
        return;
      }
      if (err.message === 'CAMPAIGN_NOT_FOUND') {
        res.status(404).json({ error: 'Campaign not found' });
        return;
      }
      console.error('[campaigns.controller] Update error:', error);
      res.status(500).json({ error: 'Failed to update campaign' });
    }
  }

  /**
   * DELETE /campaigns/:id — Delete campaign (never deletes leads)
   */
  static async remove(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const userId = req.user!.userId;
      const result = await CampaignsService.deleteCampaign(userId, id);
      res.status(200).json({ success: true, data: result });
    } catch (error: unknown) {
      const err = error as { message?: string };
      if (err.message === 'CAMPAIGN_NOT_FOUND') {
        res.status(404).json({ error: 'Campaign not found' });
        return;
      }
      console.error('[campaigns.controller] Delete error:', error);
      res.status(500).json({ error: 'Failed to delete campaign' });
    }
  }

  /**
   * POST /campaigns/:id/duplicate — Duplicate a campaign
   */
  static async duplicate(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const userId = req.user!.userId;
      const campaign = await CampaignsService.duplicateCampaign(userId, id);
      res.status(201).json({ success: true, data: campaign });
    } catch (error: unknown) {
      const err = error as { message?: string };
      if (err.message === 'CAMPAIGN_NOT_FOUND') {
        res.status(404).json({ error: 'Campaign not found' });
        return;
      }
      console.error('[campaigns.controller] Duplicate error:', error);
      res.status(500).json({ error: 'Failed to duplicate campaign' });
    }
  }

  /**
   * POST /campaigns/:id/leads — Add leads to an existing campaign
   */
  static async addLeads(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const userId = req.user!.userId;
      const leadIds = req.body.leadIds;
      if (!Array.isArray(leadIds) || leadIds.length === 0) {
        res.status(400).json({ error: 'leadIds array is required' });
        return;
      }
      const campaign = await CampaignsService.addLeadsToCampaign(userId, id, leadIds);
      res.status(200).json({ success: true, data: campaign });
    } catch (error: unknown) {
      const err = error as { message?: string };
      if (err.message === 'CAMPAIGN_NOT_FOUND') {
        res.status(404).json({ error: 'Campaign not found' });
        return;
      }
      console.error('[campaigns.controller] Add leads error:', error);
      res.status(500).json({ error: 'Failed to add leads to campaign' });
    }
  }

  /**
   * DELETE /campaigns/:id/leads/:leadId — Remove a lead from an existing campaign
   */
  static async removeLead(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id, leadId } = req.params;
      const userId = req.user!.userId;
      const campaign = await CampaignsService.removeLeadFromCampaign(userId, id, leadId);
      res.status(200).json({ success: true, data: campaign });
    } catch (error: unknown) {
      const err = error as { message?: string };
      if (err.message === 'CAMPAIGN_NOT_FOUND') {
        res.status(404).json({ error: 'Campaign not found' });
        return;
      }
      console.error('[campaigns.controller] Remove lead error:', error);
      res.status(500).json({ error: 'Failed to remove lead from campaign' });
    }
  }

  /**
   * POST /campaigns/:id/leads/remove — Batch remove leads from an existing campaign
   */
  static async removeLeads(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const userId = req.user!.userId;
      const leadIds = req.body.leadIds;
      if (!Array.isArray(leadIds) || leadIds.length === 0) {
        res.status(400).json({ error: 'leadIds array is required' });
        return;
      }
      const campaign = await CampaignsService.removeLeadsFromCampaign(userId, id, leadIds);
      res.status(200).json({ success: true, data: campaign });
    } catch (error: unknown) {
      const err = error as { message?: string };
      if (err.message === 'CAMPAIGN_NOT_FOUND') {
        res.status(404).json({ error: 'Campaign not found' });
        return;
      }
      console.error('[campaigns.controller] Batch remove leads error:', error);
      res.status(500).json({ error: 'Failed to remove leads from campaign' });
    }
  }
}
