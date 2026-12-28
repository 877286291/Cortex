import type {ReactNode} from "react";

interface SectionPageProps {
  title: ReactNode;
  description?: ReactNode;
  beforeTitle?: ReactNode;
  actions?: ReactNode;
  /** A single short button can stay next to the heading on phones. */
  compactAction?: boolean;
  children: ReactNode;
}

/** Use the available pane width even when both the menu and workspace are open. */
export function SectionPage({title, description, beforeTitle, actions, compactAction, children}: SectionPageProps) {
  return (
    <div className="@container h-full min-h-0 overflow-y-auto overscroll-contain">
      <div className="mx-auto w-full max-w-[1064px] px-4 pt-5 pb-16 @lg:px-8 @lg:pt-9">
        {beforeTitle && <div className="mb-5">{beforeTitle}</div>}
        <header className="mb-5 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 @lg:mb-6">
          <h1 className="text-2xl leading-tight font-semibold tracking-tight wrap-anywhere @lg:text-[28px]">
            {title}
          </h1>
          {description && (
            <div className={`text-muted col-span-full text-sm leading-6 ${actions ? "@xl:col-span-1 @xl:col-start-1" : ""}`}>
              {description}
            </div>
          )}
          {actions && (
            <div className={`flex flex-wrap items-center gap-2 @xl:col-start-2 @xl:row-span-2 @xl:row-start-1 ${compactAction ? "col-start-2 row-start-1" : "col-span-full mt-2 @xl:col-span-1 @xl:mt-0"}`}>
              {actions}
            </div>
          )}
        </header>
        {children}
      </div>
    </div>
  );
}
