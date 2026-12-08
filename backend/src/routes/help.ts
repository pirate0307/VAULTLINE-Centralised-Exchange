import { Router, type Request, type Response } from 'express';

type HelpArticle = {
  slug: string;
  title: string;
  summary: string;
  steps: string[];
  demoNotice: string;
};

const articles: Record<string, HelpArticle> = {
  escrow: {
    slug: 'escrow',
    title: 'How P2P escrow works',
    summary: 'Escrow temporarily holds the seller’s crypto while the buyer completes the selected payment method.',
    steps: [
      'Choose a verified advertiser and review their price, limits, and payment method.',
      'Place the P2P order. The seller’s crypto is locked in escrow; it is not released yet.',
      'Complete payment outside the exchange using the agreed payment rail, then select “Payment sent”.',
      'The seller verifies the payment and releases the crypto. If there is a dispute, support can review the order record.',
    ],
    demoNotice: 'A sell offer locks the seller’s crypto. A buy offer locks the buyer’s USDT. The buyer marks payment, and the seller or an operator releases escrow.',
  },
  futures: {
    slug: 'futures',
    title: 'How futures trading works',
    summary: 'Futures let you open a leveraged long or short position using margin instead of buying the underlying asset.',
    steps: [
      'Select isolated or cross margin and choose leverage conservatively.',
      'Set an entry, position size, and risk controls before submitting.',
      'A long benefits from rising prices; a short benefits from falling prices.',
      'Monitor maintenance margin and liquidation price. Closing a position realizes its PnL.',
    ],
    demoNotice: 'Futures use the latest VAULTLINE spot trade as the mark price. Margin is locked in the quote asset, and a position liquidates when the loss reaches that margin.',
  },
  earn: {
    slug: 'earn',
    title: 'How Earn products work',
    summary: 'Earn products allocate supported assets to a yield strategy for a stated rate and lock period.',
    steps: [
      'Review the asset, estimated APY, lockup, redemption rules, and risk label.',
      'Subscribe only with assets you do not need for active trading.',
      'Yield is calculated by the eventual Earn service and may change with product conditions.',
      'Redeem after the lock period or under the product’s flexible redemption rules.',
    ],
    demoNotice: 'Subscribing locks the principal. Rewards accrue from the product APY and are paid into the wallet when you redeem after the lock period.',
  },
};

const router = Router();

router.get('/:slug', (req: Request, res: Response) => {
  const slug = req.params.slug;
  if (typeof slug !== 'string') {
    res.status(400).json({ error: 'Help article slug is required' });
    return;
  }
  const article = articles[slug];

  if (!article) {
    res.status(404).json({ error: 'Help article not found' });
    return;
  }

  res.status(200).json({ success: true, article });
});

export default router;
