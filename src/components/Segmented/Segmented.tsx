import styles from "@/src/components/Segmented/Segmented.module.css";

/** A row of mutually exclusive buttons; the selected one is marked with `aria-pressed`. */
export function Segmented<T extends string>({
  options,
  value,
  label,
  onPick,
}: {
  options: readonly T[];
  value: T;
  label: (option: T) => string;
  onPick: (option: T) => void;
}) {
  return (
    <div className={styles.seg}>
      {options.map((option) => (
        <button
          type="button"
          key={option}
          aria-pressed={option === value}
          onClick={() => {
            onPick(option);
          }}
        >
          {label(option)}
        </button>
      ))}
    </div>
  );
}
