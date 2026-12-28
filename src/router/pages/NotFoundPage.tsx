import React from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { EmptyState } from '../../components/ui/EmptyState';
import { ROUTES } from '../routes';

export const NotFoundPage: React.FC = () => {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return (
    <div className="flex h-full items-center justify-center p-6">
      <EmptyState
        icon="search"
        title="Page not found"
        description={`There is no page at ${pathname}. The link may be old or mistyped.`}
        action={{ label: 'Go to the dashboard', onClick: () => navigate(ROUTES.HOME) }}
        secondaryAction={{ label: 'Go back', onClick: () => navigate(-1) }}
      />
    </div>
  );
};
