import { allergenLabel, inr, vegTypeLabel } from '../format';
import { FoodMark } from './Icons';

interface Line {
  dish_id: string;
  name: string;
  quantity: number;
  line_total: number;
  veg_type: string;
  allergens: string[];
}

/** "2 × Paneer Tikka ......... ₹480" with the veg / egg / non-veg mark and allergen tags. */
export function ItemLines({ items, showAllergens = true }: { items: Line[]; showAllergens?: boolean }) {
  return (
    <ul className="lines">
      {items.map((item) => (
        <li key={item.dish_id} className="line">
          <FoodMark type={item.veg_type} title={vegTypeLabel(item.veg_type)} />
          <div className="line-main">
            <span className="line-name">
              <span className="line-qty num">{item.quantity} ×</span> {item.name}
            </span>
            {showAllergens && item.allergens.length > 0 ? (
              <span className="tag-row" aria-label={`Contains ${item.allergens.map(allergenLabel).join(', ')}`}>
                {item.allergens.map((a) => (
                  <span key={a} className="tag">
                    {allergenLabel(a)}
                  </span>
                ))}
              </span>
            ) : null}
          </div>
          <span className="line-total num">{inr(item.line_total)}</span>
        </li>
      ))}
    </ul>
  );
}
